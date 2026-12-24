# Staging: trying changes before they go live

Staging is a second, private copy of the whole site. Changes go there first, so you can use them on your phone before staff or customers see anything. This guide is for the owner. The technical notes are in [README-deploy.md](../README-deploy.md#staging-devstaffstrangerscoffeecom).

| What it is | Staging address |
|---|---|
| Diary | https://dev.staffstrangerscoffee.com |
| Staff orders | https://dev.staffstrangerscoffee.com/orders |
| Rota | https://dev.staffstrangerscoffee.com/rota/ |
| Admin | https://dev.staffstrangerscoffee.com/admin |
| Wholesale | https://dev.staffstrangerscoffee.com/wholesale/ |
| Shop | https://dev.staffstrangerscoffee.com/shop/ |

**The live site keeps its separate addresses.** Only staging has everything at one. So looking at staging can't show how the live site's addresses work together, such as a link from Admin to the shop, or one sign-in covering the diary and the rota. The automatic tests check that instead.

- It has its own database and its own login. It can't see or change anything on the live site.
- Nothing leaves it. No emails, Slack or WhatsApp messages, payments, postage, QuickBooks or Zettle. Emails it would have sent are kept for you to read.
- Every page of the site has a yellow bar at the top: "Staging: made-up data, nothing is sent". Its links go to each part of staging. No yellow bar on the diary, rota, Admin or ordering pages means you're on the live site.
- Don't put real customers' or staff details in it.

## Set it up

**Nothing to do.** No second project, no secrets and no settings. When Claude pushes a change to staging's branch, the live project in Cloudflare (**strangersrepo**) builds it and puts it on staging. The first time takes longer, because it makes staging's own database, file store and web address. A new address can take up to 15 minutes to answer.

**A red cross on the build is normal.** Cloudflare's usual build for a branch would go on to send it to the live site's project. Staging's build stops before that, and Cloudflare counts stopping as a failure. The build's last lines say **STAGING IS READY** when it worked. To get a green tick instead, open **strangersrepo → Settings → Build** in Cloudflare and set the **Preview command** box to `npm run preview:worker`. You don't have to.

**If it says STAGING NEEDS ATTENTION**, send Claude a screenshot of the last lines. They say what went wrong. The live site isn't touched. One thing may need you, once ("(check)" marks wording nobody has seen on Cloudflare's screen yet):

- **It says to add "Account, D1, Edit".** The key Cloudflare builds with can't make databases yet. Open **My Profile → API Tokens** (check), edit the one **strangersrepo** already uses, add **Account**, **D1**, **Edit**, and save. Don't make a new key.

Then ask Claude to update staging again.

## Signing in

1. Open any address in the table. Each one asks for a username and password.
2. The username is `strangers`. Claude gives you the password: three groups of five letters and numbers. Capitals, spaces and dashes don't matter. Let your phone save it.
3. That's all. You're signed in to the diary, rota and Admin as staging's admin, and that device can open all six for 30 days.

The first time, staging fills itself with made-up data. It usually takes less than a minute. Keep the page open, and the site opens when it's done. If you close it early, open staging again and it carries on.

**Anyone with this login can use staging, so don't post it or send it to a group.** The site's code is public on GitHub, so the password is never kept there, only a scrambled check of it. Ask Claude for a new one at any time. The old password, and every device that used it, then stops working.

If you sign out, sign in again with the same username and password. "Staging is closed" means it has no login. Ask Claude to put that right.

In the shop you can look at every coffee, fill a basket and go through the checkout. The last step, placing the order, doesn't work on staging, and nor do shop accounts and the contact form, because an outside service handles them. The page says so. The coffees and prices are the ones built into the shop's pages, so they can differ from the live ones. Gift cards can't be bought either, because the current online shop sells them. Links to the live shop open staging's shop instead.

## Sample data

Tap **Logins** in the yellow bar for a list of every made-up person and wholesale business. To see staging as one of them, sign out, then use their username with staging's own password.

The ordering site has its own sign-ins, as on the live site. Signed in as `strangers`, `/wholesale/` shows the staff preview. To order as a customer, open https://dev.staffstrangerscoffee.com/wholesale/signin and sign in as a made-up business such as `larkspur.hotel`. `/wholesale/` then shows that business until you sign it out.

**Start again** on that page, signed in as `strangers`, clears staging and fills it afresh. Do it when the dates feel old. The `strangers` login and any accounts you made stay. It can't touch the live site.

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

Merging also deletes staging's branch on GitHub. Staging carries on showing what it had, but it can't be updated until the branch is made again from `main` with the same name. Ask Claude to do that before starting the next change.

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

- **Nothing is taken away.** Every database change up to number 132 (checked on 24 December 2026) adds something. None removes or renames a table or column that an older version uses. An older version also accepts a newer database. So an older version should keep working, and the going-live check refuses a change that removes or renames anything unless it's been agreed.
- **That isn't a promise for every case.** An older version may not show or understand things saved by the newer one, and a few changes altered existing records or added stricter rules. If the list in step 2 above mentions a database change, ask "what happens if we go back?" before saying yes.
- **Going back doesn't undo what people saved,** or anything already sent: emails, invoices, postage and messages. Records saved wrongly need correcting separately. There are nightly backups in Admin.

## For whoever runs the check

```
npm run test:record                   # both test suites on this commit, and keeps the result
npm run go-live:check -- --url        # reads staging's version from its sign-in form; needs no password
npm run go-live:check -- --staging-release=abcdef12     # or give the Build from staging's Admin settings
```

- It exits with an error if anything isn't ready. It has no option to merge, push, open a pull request or deploy, or to leave a check out. It writes only temporary files.
- `test:record` runs the usual `npm test` and `npm run test:e2e` and saves the result in the repository's `.git` folder for that exact commit. Any uncommitted change, failure, unfinished run or part of a suite doesn't count, and a new commit needs new records. Run one suite with `-- api` or `-- browser`. The seal on a record catches accidents and careless edits, not someone determined to forge one. GitHub runs all the tests again anyway.
- A change to the live settings that was meant is named with `--expect=vars.NAME`, and a database change that removes something with `--expect=migration:129`. The report prints the exact words. Agree each with the owner first.
- A shipped database change can never be edited. That includes one that has only run on staging: staging won't run it again, so its database would no longer match. Add another at the end instead.
- **Updating staging.** Push to `claude/dazzling-gauss-7jzj6o`. The live project's branch build deploys it to `strangers-staging` in a few minutes. It never deploys the live site.
- **A new login.** `npm run staging:login -- /a/private/folder/staging-login.txt` saves the password in that file, which must be outside the repository and any copy of it, and shows nothing. Give the file to the owner, commit `staging-login.json` (it holds only a salt and hash) and push. Never paste the password into a commit, a pull request or a log.
- Turning staging off: delete the `strangers-staging` Worker, its database and its file store in Cloudflare. Don't delete the API token: the live site uses it.
