# Staging: trying changes before they go live

Staging is a second, private copy of the whole site. Changes go there first, so you can use them on your phone before staff or customers see anything. This guide is for the owner. The technical notes are in [README-deploy.md](../README-deploy.md#staging-devstaffstrangerscoffeecom).

| Staging address | What it is |
|---|---|
| https://dev.staffstrangerscoffee.com | Diary, and staff orders at `/orders` |
| https://rota.dev.staffstrangerscoffee.com | Rota |
| https://admin.dev.staffstrangerscoffee.com | Admin |
| https://trade.dev.staffstrangerscoffee.com | Wholesale ordering |
| https://shop.dev.staffstrangerscoffee.com | Online shop |

- It has its own database and its own sign-ins. It can't see or change anything on the live site.
- Nothing leaves it. No emails, Slack or WhatsApp messages, payments, postage, QuickBooks or Zettle. Emails it would have sent are kept for you to read.
- Every page of the site has a yellow bar at the top: "Staging: made-up data, nothing is sent". No yellow bar on the diary, rota, Admin or ordering pages means you're on the live site.
- Don't put real customers' or staff details in it.

## Set it up once

You make an empty second project in Cloudflare, then connect it to the site's repository. **There are no passwords, keys or secrets to make or save.** It takes about 10 minutes, and is easier on an iPad or computer. "(check)" marks wording nobody has seen on Cloudflare's screen yet, so it may differ a little.

Do it in this order. **Don't choose GitHub when you make the project:** that starts a run straight away, with a setting that would move the live site's addresses onto the new, empty project.

1. Sign in at dash.cloudflare.com and open **Workers & Pages**. Choose **Create application**, then the plain starter, **Hello World** (check).
2. Name it `strangers-staging`, exactly, and choose **Deploy**. This puts up a page that says hello, nothing more.
3. Open the new project, then **Settings → Builds → Connect**. Choose **GitHub** and the repository **StrangersRepo**.
4. Fill in the form, exactly as here:

   | Box | What to put |
   |---|---|
   | Git branch | `claude/dazzling-gauss-7jzj6o` |
   | Build command | leave empty |
   | Deploy command | `npm run deploy:staging`. **Replace** the `npx wrangler deploy` Cloudflare fills in |
   | Preview builds for other branches (check) | off |
   | API token | the one that's already there for the live project, **strangersrepo**. Don't create a new one |

5. Save. Nothing runs yet: a run starts only when something is pushed to that branch.
6. **Send Claude a screenshot of those settings.** Claude checks them, then pushes, which starts the first run. It makes staging's own database, file store and web addresses.
7. When Claude says it has worked, open your private link.

**If something goes wrong**

- **The run says `Missing script: "deploy:staging"` or mentions "main".** It ran from the live site's branch. The live site wasn't changed. In the new project, open **Settings → Build → Branch control** (check), choose the branch above, turn off preview builds and save. Then ask Claude to push to that branch, which starts a new run by itself. Don't use **Retry build**: it repeats the same wrong version.
- **It stops while making the database.** Cloudflare's standard key doesn't include databases. Open **My Profile → API Tokens** (check), edit that same key, add **Account**, **D1**, **Edit**, and save. Then open the failed run and choose **Retry build** (check). You don't need a new key.
- **Cloudflare opens a pull request on GitHub** to change a name in the settings. **Close it straight away, without merging.** A ready pull request here merges itself, and that one would change the live site.
- **Anything else.** Send Claude a screenshot of the last lines.

## Your first visit

1. Open your private link on your phone. It starts `https://dev.staffstrangerscoffee.com/staging/open#`. It opens all five addresses on that device for 30 days.
2. The first time, the page says "Set up the first admin". Make your account there. It's separate from your live one, so use a different password. Do this soon: until then, anyone with the link could.
3. The links in the yellow bar go to each part of staging.

**Anyone with the link can open staging, so don't post it or send it to a group.** Keep it in your password manager or a note. The address bar doesn't show all of it once it has opened, so a bookmark won't work. If a page asks for the link, paste it in.

To replace the link, ask Claude for a new one. The old one, and every device it opened, then stops working. If you forget your admin password, choose **Reset admin password** on the sign-in page and paste the link where it asks.

"Staging is closed" means it has no link. Ask Claude to put that right.

Wholesale customers sign in separately, as on the live site. Signing in to a shop account doesn't work on staging, because an outside service handles it, and nor does buying a gift card, because the current online shop sells them. Links to the live shop open staging's shop instead.

## Sample data

A new staging site is empty. As the admin you made above:

1. Open https://dev.staffstrangerscoffee.com/staging/data.
2. Choose a password of at least 12 characters for the made-up people, then tap **Fill with sample data**. Keep the page open until it says it has finished.
3. **Start again** clears staging and fills it afresh. Your own admin account stays. It can't touch the live site.

The sample data is all made up. Never copy a live backup into staging.

## Reading the emails

Tap **Emails** in the yellow bar, or open https://dev.staffstrangerscoffee.com/staging/outbox. You must be signed in as an admin. It lists the newest 200, kept for 30 days. Links inside them work, so you can try an invitation or a password reset. "See it as designed" shows the email as the customer would get it.

## Running the regular jobs

The live site does some things on a timer: every five minutes, every quarter of an hour, the Monday summary and the nightly backup. Staging has no timer. Open https://dev.staffstrangerscoffee.com/staging/jobs and tap the one you want, or **Run all of them**. If something you expect hasn't happened, such as a holiday reminder, run the jobs first.

## Going live

Nothing on staging goes live by itself. This is the whole route:

1. Try the changes on staging.
2. Ask Claude: "Is staging ready to go live?" It runs a check that only looks, and shows you a list marked OK or NOT READY. The check covers:
   - everything is saved to GitHub, and nothing already live is missing
   - staging is showing exactly this version
   - every test passed on exactly this version, and none was switched off. Any test taken out is listed
   - database changes only add to the end of the list
   - the live site's settings, and what builds and tests it, haven't changed, or only as listed
   - a trial build of the live site has no staging behaviour in it
3. Read the list, including any database or settings changes. If you're happy, **say yes clearly**. Nobody should go further without it.
4. A person then opens a pull request on GitHub into `main`.

**Opening that pull request is what sends it live.** Unless it's marked as a draft, it merges itself as soon as the tests pass, and Cloudflare then updates all of these together:

- staffstrangerscoffee.com
- rota.staffstrangerscoffee.com
- admin.staffstrangerscoffee.com
- preview.staffstrangerscoffee.com
- strangerscoffee.trade

They can't go live separately. Choose a quiet time, not a busy service or the morning packing.

Merging also deletes the staging branch on GitHub. Staging carries on showing what it had, but it can't be updated until the branch is made again from `main` with the same name. Ask Claude to do that before starting the next change.

## Checking the live version

1. Open https://admin.staffstrangerscoffee.com, then **Settings → About Strangers**.
2. It shows the version and build, such as `Version 2026.12.22.1430 · Build abcdef12`. The version is the date and time.
3. Ask Claude which build should be live and compare. **It won't be the build you saw on staging**, because merging gives the same changes a new code.
4. Open the diary, rota, orders and the wholesale site, and look at Admin's Today page for any new errors.

If the version hasn't changed after about 15 minutes, look at the live project's build history in Cloudflare (it's called **strangersrepo** there).

## Going back to the version before

**The usual way.** Ask Claude to undo the change. It makes a pull request that reverses it, which goes through the tests and goes live like any other. Allow about the same time as going live took.

**In an emergency**, Cloudflare can put the last version back straight away: **strangersrepo → Deployments**, find the version before and choose **Rollback**. Then ask for the usual way as well, because the next update to `main` replaces it. Cloudflare can refuse this if the update added a new kind of live-updates store.

### What happens to the database

Going back changes the site's code only. The database stays as it is.

- **Nothing is taken away.** Every database change so far (all 128, checked on 22 December 2026) adds something. None removes or renames a table or column that an older version uses. An older version also accepts a newer database. So an older version should keep working, and the going-live check refuses a change that removes or renames anything unless it's been agreed.
- **That isn't a promise for every case.** An older version may not show or understand things saved by the newer one, and a few changes altered existing records or added stricter rules. If the list in step 2 above mentions a database change, ask "what happens if we go back?" before saying yes.
- **Going back doesn't undo what people saved,** or anything already sent: emails, invoices, postage and messages. Records saved wrongly need correcting separately. There are nightly backups in Admin.

## For whoever runs the check

```
npm run test:record                   # both test suites on this commit, and keeps the result
npm run go-live:check -- --url        # reads staging's version from its closed page; needs no link
npm run go-live:check -- --staging-release=abcdef12     # or give the Build from staging's Admin settings
```

- It exits with an error if anything isn't ready. It has no option to merge, push, open a pull request or deploy, or to leave a check out. It writes only temporary files.
- `test:record` runs the usual `npm test` and `npm run test:e2e` and saves the result in the repository's `.git` folder for that exact commit. Any uncommitted change, failure, unfinished run or part of a suite doesn't count, and a new commit needs new records. Run one suite with `-- api` or `-- browser`. The seal on a record catches accidents and careless edits, not someone determined to forge one. GitHub runs all the tests again anyway.
- A change to the live settings that was meant is named with `--expect=vars.NAME`, and a database change that removes something with `--expect=migration:129`. The report prints the exact words. Agree each with the owner first.
- A shipped database change can never be edited. That includes one that has only run on staging: staging won't run it again, so its database would no longer match. Add another at the end instead.
- **Updating staging.** Push to `claude/dazzling-gauss-7jzj6o`. Cloudflare builds and deploys it, in a few minutes. It never deploys the live site.
- **A new link.** `npm run staging:link -- /a/private/folder/staging-link.txt` saves the link in that file, which must be outside the repository and any copy of it, and shows nothing. Give the file to the owner, commit `staging-link.json` (it holds only the link's SHA-256) and push. Never paste the link into a commit, a pull request or a log.
- Turning staging off: delete the `strangers-staging` project, its database and its file store in Cloudflare. Don't delete the API token: the live site uses it.
