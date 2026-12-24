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

1. Have your normal server address handy. If Jellyfin auto-connects to it, use **Select Server** in the normal Jellyfin client's user menu to open the app's server picker. In the picker, enter the private HTTPS test server address and leave **Automatically connect on app launch** unchecked for the test entry.
2. Photograph the first completed check. Include the run code, visit number, all results, and browser engine.
3. Fully close Jellyfin using the TV's app controls. Launch it again, select the same test server, and photograph the completed result.
4. Switch the TV off and then on. Quick Start+ can resume a suspended app. For a cold-start test, temporarily disable Quick Start+ if available and restore your setting afterward. Open Jellyfin, select the same test server, and photograph the completed result.
5. Choose **Return to server list** on the diagnostic page. You can also fully close and reopen the app with test auto-connect disabled. Remove the test entry if the installed app offers that action, then select your normal server and restore your usual auto-connect choice. On wrapper build 407a130, the disabled test address may remain in recents until it ages out. Stop the script and remove the temporary proxy mapping.

Each successive photo must show the **same run code and a higher visit number**. The screen also shows the time since the previous visit. A changed run code means the run expired or the server restarted. A higher number confirms a new page check. Use the steps above to establish what happened between visits, since reloading or reconnecting also increments the number. If the TV resumes the old screen with the same number, record that it resumed. Reconnect to gather a fresh result and label it as a reconnect.

## Read the results

**Saved now only** means the value was readable immediately after saving it. Once a check reaches server verification, it establishes the baseline. A visit without successful verification can advance the visit number, and the next successful check still serves as the first completed check if there is no baseline yet. After a baseline exists, **Saved now only** means the earlier value did not come back. **Came back** means the iframe presented a matching value before any new write on that visit. **Unavailable** means the check ran but found neither a matching previous value nor a readable newly saved value. **Not tested** means the check stopped before that row could be evaluated. Reconnect and photograph a completed check.

Chromium 51–66 rejects cookies with an explicit `SameSite=None` in cross-site use. This includes Chromium 53 on webOS 4.x and affects both Secure rows. The cookie without a SameSite attribute tests the engine's default behavior. [Chromium compatibility notes](https://www.chromium.org/updates/same-site/incompatible-clients/)

| Result | What it means for household login |
| --- | --- |
| Cookie without SameSite | If it comes back, the engine default worked on this TV. Defaults vary by engine and version. |
| SameSite=Lax cookie | If it comes back, a conventional cookie worked in the tested app context. |
| SameSite=None Secure cookie | If it comes back, a cross-site HTTPS session cookie is a candidate for this TV. |
| SameSite=None Secure Partitioned cookie | If it comes back while the unpartitioned Secure cookie does not, partitioned cookies are a candidate. Older engines may ignore the attribute. A positive result alone does not establish isolation between embedding sites. |
| localStorage | If it comes back, an in-frame client can recover a saved value on this TV. Script-accessible storage has different security properties from an HttpOnly cookie. |
| In-page secret via custom header | A successful result shows that the page can send a custom header to its server. The page gets a fresh copy of the secret from the server on each visit, so this says nothing about persistence. |

The script uses random throwaway values and keeps one expiring run with up to 256 page visits in memory. It does not record client addresses. Run it with one TV so an unrelated visit cannot turn the TV's first visit into a repeat visit. Desktop iframe results are a smoke test. Storage policy and app lifecycle behavior must be checked on the actual LG TV.
