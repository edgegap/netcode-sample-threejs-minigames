// Matchmaker settings for every game. Run `node scripts/edgegap-setup.mjs` (it prints the URL and token),
// or copy them from the dashboard (Matchmaker > your matchmaker), then put them here or in
// client/config.local.js (git-ignored, same shape), or pass ?mm=<url>&token=<token> in the page URL.
//
// The Auth Token is the matchmaker's client token: it is made to ship in game clients and gives
// no access to your Edgegap account. Never put your Edgegap API token here.
export default {
  matchmakerUrl: "",
  matchmakerToken: "",
};
