# Staff access at shift change

## Write limits

Each counted save reserves the employee and network allowances in one D1
statement. Both counters are checked before either changes. The employee key
works across every device and site. Anonymous calls retain their separate
per-IP allowance. With the default setting of 600 per 15 minutes the shared
signed-in address ceiling is 18,000. A shift of 150 employees making four
counted saves a minute consumes 9,000 reservations in that window. This is
a budget calculation. Use the isolated capacity benchmark to measure time.

Password, PIN and recovery checks still share 30 reservations per IP per 15
minutes. Each reservation must succeed before credential verification. A
password sign-in can wait 300–599 ms once for valid sign-ins to release slots.
Successful passwords release the slot and update the account together.
Concurrent failures retain the per-account five-attempt protection.

## Employee sign-in modes

| STAFF_HOST_SESSIONS | Staff sign-in |
| --- | --- |
| Unset or 0 | Existing shared staff session |
| 1 | Independent host sessions |
| 2 | Host sessions with one sign-in on the diary for Admin and Rota |

Mode 2 needs the same D1 authority on the three employee origins. All three
must use HTTPS on the standard port, with COOKIE_DOMAIN as the diary hostname
and explicit ADMIN_HOST and ROTA_HOST subdomains. Only the exact staff hosts
participate. Trade and consumer sites remain separate.

The receiving app keeps a five-minute verifier and the return path in an
HttpOnly host-only cookie. The diary receives a signed challenge. It checks
the employee, role, session version, expiry and revocation before issuing
a random 30-second code tied to the destination and verifier. The receiving
app rechecks those facts and spends the code in one conditional statement.
Only the code hash is retained. Transfer redirects use no-store and
no-referrer. Suppress query strings for sign-in and transfer paths in logs.
A code on its own cannot create a session. Keep all telemetry free of cookies.

A transferred session inherits its original ID and expiry. A replaced
verifier or an expired code returns the tab to local sign-in without
starting another redirect. A PIN switch invalidates copies on the other
hosts at their next server check. PIN device trust stays on the host
where the password was entered.

When a user starts sign-out, the browser writes a single shared cancellation
bit. Its name contains a digest of the random session ID. It carries no
employee ID, role, credential or account information. If sign-out loses its
connection, other hosts can still cover the matching session. The server
checks the marker against an independently authenticated staff cookie and
persists revocation before returning any more protected data. A stale tab
cannot sign out a newer session by presenting the old tag. Independent
password and passkey sign-ins remain separate. Server revocation requires
connectivity. Cookie change events speed up concealment in browsers that
support them. Other browsers check on focus, access and periodic proof.

## Rollout and rollback

1. Apply migrations through 119 and all subsequent migrations required by
   the chosen build. Validate the three origins in an isolated environment.
2. Before switching modes, wait for local saves to complete, pause sign-ins
   and drain in-flight employee requests. Run `scripts/rotate-staff-sessions.sql`
   against the intended D1 authority during this cutover. This is an explicit
   all-staff sign-out and resets device trust. Buyers keep their sessions.
   No automatic migration performs this operation.
3. Switch the authority to the chosen mode and verify all three hosts before
   reopening access. Avoid a split rollout of authentication modes. Test the
   original URL after a fresh login, grant removal, a PIN switch, cross-host
   logout, expired exchange and a repeated transfer code. Check that Trade
   and consumer cannot accept employee sign-in.
4. On rollback, drain sign-ins and rotate again before bringing back an older
   mode. This prevents devices retaining an older cookie from resuming it.
   Keep the additive tables. After any database restore, rotate before serving
   staff traffic because earlier session and revocation records may reappear.

Run `node --experimental-strip-types --test test/shared-shift-access.test.mjs`
for the budget and exchange tests. Run
`node --test test/brokered-logout.e2e.test.mjs test/session-backoff.e2e.test.mjs`
for the browser checks. Existing platform and permission suites
exercise both earlier modes. A passing local test does not establish
production capacity.
