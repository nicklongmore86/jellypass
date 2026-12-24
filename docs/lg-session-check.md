# LG webOS session check

Use this standalone diagnostic with one TV at a time to check which kinds of state the stock Jellyfin app can keep in its server iframe. The page needs no input. It follows the public-info and manifest handoff in [jellyfin-webos 407a130](https://github.com/jellyfin/jellyfin-webos/blob/407a130/frontend/js/index.js).

## Run it privately

Run from the checkout with Node.js 22 or later. No dependency installation is needed.

```sh
node scripts/lg-session-check.mjs
```

Point an existing HTTPS reverse proxy at `http://127.0.0.1:8097` using a dedicated test hostname at the root of its own origin. Use a certificate the TV trusts. Let the proxy pass the manifest and public-info CORS headers, `Set-Cookie`, `Cookie`, and `X-LG-Session-Check` through. The proxy must allow the app to frame the page. Restrict access to the private network and disable request logging for the test host if the proxy would otherwise retain client addresses. Use `--port` to change the listening port and `--bind` to specify another interface if the proxy cannot reach loopback. The process binds to `127.0.0.1` by default.

Plain HTTP results are invalid for both Secure cookie tests. Use the proxy's HTTPS URL on the TV. Keep the process running throughout the test and finish within 30 minutes of the first visit. Press Ctrl+C to stop it and remove the temporary proxy mapping when finished.

## On the TV

1. Have your normal server address handy. In the stock Jellyfin app's server picker, enter the private HTTPS test server address. Leave **Automatically connect on app launch** unchecked for the test entry.
2. Read the first-visit result and photograph the full screen, including the run code and browser engine.
3. Fully close Jellyfin using the TV's app controls. Launch it again, select the same test server, and photograph the repeat result.
4. Switch the TV off and then on. If the model has Quick Start+ enabled, a normal off/on can resume a suspended app. For a test of a cold start, disable Quick Start+ temporarily if available and restore your setting afterward. Open Jellyfin, select the same test server, and photograph the repeat result.
5. Return to the server picker. Remove the test entry if the installed app provides a remove action, then select your normal server and restore your usual auto-connect choice. The referenced wrapper has no per-entry removal UI. On that build, reconnect to the normal server and have the operator remove the temporary proxy mapping and stop the script. The disabled test address may remain in the recent-server list until it ages out.

The photographs should show the same run code. A changed code means the test expired or the process restarted. A repeat result means the page made a new request during that run. It cannot tell a reload from an app restart or power cycle. If the TV resumes the old screen without showing a repeat result, reconnect to the test server to force a new visit before taking the photo.

## Read the results

**Saved now only** means the iframe read the value immediately after trying to save it. **Came back** means the iframe presented a matching value before any new write on that visit. **Unavailable** means neither check succeeded.

| Result | What it means for household login |
| --- | --- |
| SameSite=Lax cookie | If it comes back, a conventional cookie worked in the tested app context. |
| SameSite=None Secure cookie | If it comes back, a cross-site HTTPS session cookie is a candidate for this TV. |
| SameSite=None Secure Partitioned cookie | If it comes back while the unpartitioned Secure cookie does not, partitioned cookies are a candidate. Older engines may ignore the attribute. A positive result alone does not establish isolation between embedding sites. |
| localStorage | If it comes back, an in-frame client can recover a saved value on this TV. Script-accessible storage has different security properties from an HttpOnly cookie. |
| In-page secret via custom header | A successful result shows that the page can send a custom header to its server. The page gets a fresh copy of the secret from the server on each visit, so this says nothing about persistence. |

The script uses random throwaway values and keeps one expiring run in memory. It does not record client addresses. Run it with one TV so an unrelated visit cannot turn the TV's first visit into a repeat visit. Desktop iframe results are a smoke test. Storage policy and app lifecycle behavior must be checked on the actual LG TV.
