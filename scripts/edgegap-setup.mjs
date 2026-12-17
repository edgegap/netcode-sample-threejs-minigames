#!/usr/bin/env node
// Sets up the Edgegap side of this sample through the Edgegap API, no dashboard needed:
//   registry -> short-lived credentials -> docker push -> app + one version per game -> matchmaker (start + URL/token)
//
//   export EDGEGAP_API_TOKEN="token <your API token>"      # dashboard: User Settings > Tokens
//   node scripts/edgegap-setup.mjs --image threejs-minigames:local
//
// Options:  --image <local docker image>   build with: docker build --platform linux/amd64 -t threejs-minigames:local .
//           --tag <version tag>            default: UTC YYYYMMDD-HHMM, used as image tag and as the version suffix
//           --app <name>                   default: threejs-minigames
//           --name <matchmaker name>       default: threejs-minigames (reused when it already exists)
//           --only registry|matchmaker     skip the other half (default: everything)
//           --delete                       stop and delete the matchmaker instance
// Idempotent: reuses the registry, app, versions (their image tag is updated) and the matchmaker.
// The matchmaker URL and token are printed only, never written to tracked files.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const utc = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
const { values: o } = parseArgs({
  options: {
    image: { type: "string", default: process.env.IMAGE },
    tag: { type: "string", default: process.env.EDGEGAP_TAG ?? utc },
    app: { type: "string", default: process.env.EDGEGAP_APP ?? "threejs-minigames" },
    name: { type: "string", default: process.env.EDGEGAP_NAME ?? "threejs-minigames" },
    only: { type: "string", default: "all" },
    delete: { type: "boolean", default: false },
  },
});
if (!process.env.EDGEGAP_API_TOKEN) { console.error('Set EDGEGAP_API_TOKEN (the value starts with "token ").'); process.exit(1); }
let auth = process.env.EDGEGAP_API_TOKEN;
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`;

const API = process.env.EDGEGAP_API_URL ?? "https://api.edgegap.com";
const MM = `${API}/v3/managed-services/matchmaking`;
const GAMES = ["blaster", "kart", "soccer", "cycles", "sumo"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body, okStatuses = []) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) fail(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

async function registryAndVersions() {
  const reg = (await call("POST", "/v3/container-registry")).json;
  const host = reg.registry_host ?? "registry.edgegap.com";
  console.log(`Registry: ${host}/${reg.project}`);

  const icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await call("POST", "/v1/app", { name: o.app, is_active: true, image: icon }, [409]);
  console.log(`App: ${o.app}`);

  if (!o.image) return console.log("No --image given: registry and app are ready; run again with --image to push and create the versions.");
  const cred = (await call("POST", "/v3/container-registry/short-lived-credentials", { label: "threejs-minigames-setup" })).json;
  const remote = `${host}/${reg.project}/${o.app}:${o.tag}`;
  try {
    run("docker", ["tag", o.image, remote]);
    for (let attempt = 1; ; attempt++) { // new credentials can take a few seconds to be accepted
      run("docker", ["login", host, "--username", cred.username, "--password-stdin"], cred.secret);
      if (run("docker", ["push", remote], undefined, attempt >= 4) === 0) break;
      await sleep(5000);
    }
  } finally {
    await call("DELETE", `/v3/container-registry/short-lived-credentials/${cred.id}`, undefined, [404]);
    spawnSync("docker", ["logout", host], { stdio: "ignore" });
  }

  for (const game of GAMES) {
    const name = `${game}-v1`;
    const tagOnly = { docker_tag: o.tag, docker_image: `${reg.project}/${o.app}` };
    const upd = await call("PATCH", `/v1/app/${o.app}/version/${name}`, tagOnly, [404]);
    if (upd.status === 404) {
      await call("POST", `/v1/app/${o.app}/version`, {
        name, is_active: true, docker_repository: host, registry_profile: "Edgegap", ...tagOnly,
        req_cpu: 256, req_memory: 512, req_video: 0, max_duration: 30,
        envs: [{ key: "GAME", value: game, is_secret: false }],
        ports: [{ port: 7777, protocol: "WS", to_check: true, tls_upgrade: true, name: "gameport" }],
      });
    }
    console.log(`Version: ${name} -> ${o.tag}`);
  }
}

async function matchmaker() {
  const list = (await call("GET", "/v3/managed-services/matchmaking/instances?limit=100")).json.data ?? [];
  let inst = list.find((i) => i.name === o.name);
  if (o.delete) {
    if (!inst) return console.log(`Matchmaker '${o.name}' not found`);
    if (inst.status !== "stopped") {
      await call("POST", `/v3/managed-services/matchmaking/instances/${inst.id}/stop`);
      for (let i = 0; i < 60; i++) {
        if ((await call("GET", `/v3/managed-services/matchmaking/instances/${inst.id}`)).json.status === "stopped") break;
        await sleep(5000);
      }
    }
    await call("DELETE", `/v3/managed-services/matchmaking/instances/${inst.id}`);
    return console.log(`Matchmaker '${o.name}' deleted`);
  }
  if (!inst) {
    const config = JSON.parse(await readFile(new URL("../edgegap/matchmaker-config.json", import.meta.url), "utf8"));
    delete config.version; // the service version is set on the instance
    for (const p of Object.values(config.profiles)) p.application.name = o.app;
    inst = (await call("POST", "/v3/managed-services/matchmaking/instances", {
      name: o.name, description: "Three.js minigames sample", config, tier: "free", location: null, service_version: "3.3.3",
    })).json;
    console.log(`Matchmaker '${o.name}' created`);
  } else console.log(`Matchmaker '${o.name}' reused`);
  if (inst.status !== "running") await call("POST", `/v3/managed-services/matchmaking/instances/${inst.id}/start`, undefined, [409]);
  let access = {};
  for (let i = 0; i < 60; i++) {
    access = (await call("GET", `/v3/managed-services/matchmaking/instances/${inst.id}/access`, undefined, [404, 409])).json;
    if (access.url) break;
    await sleep(5000);
  }
  if (!access.url) fail("The matchmaker did not start in time.");
  console.log(`\nMatchmaker URL:   ${access.url}`);
  console.log(`Matchmaker token: ${access.token}`);
  console.log("Put both in client/config.local.js (git-ignored), or open a game page with ?mm=<url>&token=<token>.");
  console.log("Free-tier matchmakers run 3 hours; run this script again to start it again.");
}

function run(cmd, args, input, mustSucceed = true) {
  const r = spawnSync(cmd, args, { input, stdio: [input ? "pipe" : "inherit", "inherit", "inherit"] });
  if (r.status !== 0 && mustSucceed) fail(`${cmd} ${args[0]} failed`);
  return r.status;
}
function fail(msg) {
  throw new Error(msg); // thrown, so the `finally` that deletes the short-lived credentials still runs
}

try {
  if (o.delete) await matchmaker();
  else {
    if (o.only !== "matchmaker") await registryAndVersions();
    if (o.only !== "registry") await matchmaker();
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
