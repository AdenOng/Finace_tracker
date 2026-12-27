# Finfolio

Self-hosted net worth and spending tracker for people with accounts at several brokers and banks.
Statements and screenshots are read by an LLM of your choice (opencode, any OpenAI-compatible or
Anthropic-compatible endpoint) into structured data, which you review before anything is saved.

Built on the T3 stack: Next.js (App Router), tRPC, Drizzle + Postgres, Better Auth, Tailwind.

## Android app

The Expo React Native app lives in [`mobile/`](mobile/README.md). It connects to this
server and shares your existing sign-in and financial data. It has its own Bun lockfile
and native dependencies; the root package remains the Next.js backend and web app.

Install the root dependencies with `bun install --frozen-lockfile`, then install the
mobile dependencies with `bun install --cwd mobile --frozen-lockfile`. See the
[mobile setup guide](mobile/README.md) for running Metro, building an Android APK,
and connecting an emulator or physical phone to your Finfolio server.

Production mobile connections require an HTTPS server URL. Local development can
use the Android emulator's host address, `http://10.0.2.2:3000`, while the backend
runs with `bun run dev`. The app asks for the server address on first launch.
No database credentials or AI provider keys belong in the mobile app.

Android supports native statement imports under **More → Imports**, including PDF/image
selection, upload progress, review, Keep/Skip decisions, category/amount corrections and
balance checks before saving. Spending supports transaction details, edit/delete, date
selection and account/category filters. Retrying an unchanged manual save uses the same
idempotency key. Reconciled records remain protected by the backend.

Under **More**, the app can ask for a fingerprint or the phone's screen lock when it opens, and can
remind you before card bills and planned payments are due. Reminders are set on the phone and never
show amounts. See the [mobile guide](mobile/README.md#app-lock).

The app checks `/api/health` before saving a server address. This public endpoint only
reports whether Finfolio and its database are reachable; authenticated import availability
checks verify that an eligible AI provider lists the configured model. Actual extraction
still needs working provider credentials and model access.

Start the complete local stack with `bun run services:up`, and inspect it with
`bun run services:status`. These use the existing `finfolio` Compose project, `.env` and
database volume. Put the web service behind your existing HTTPS reverse proxy/tunnel for
release APKs; Compose publishes it on loopback. For host development, `bun run ai:serve`
starts an installed OpenCode CLI using the existing credentials and `.env`, alongside
`bun run dev`. With Snap Bun, use `node --env-file=.env scripts/serve-ai.mjs` and
`docker compose up -d --build db opencode app` directly from a normal terminal.
Default local OpenCode provider URLs follow `OPENCODE_URL` when moving between host
development and Docker; explicitly configured custom provider URLs remain unchanged.

The mobile client uses the same per-user API access checks, invitation policy and
two-factor requirements as the web app. Initial account setup, invitations, passkey
management, administration, and advanced workflows remain available on the web.

For safe local testing, `bun scripts/mobile-test-server.ts` starts a disposable
backend with synthetic accounts and real authentication at port 3100, without
using your Postgres database or changing `.env`. See the
[isolated backend guide](docs/mobile-backend-testing.md) and
[mobile architecture](docs/mobile-architecture.md).
Use `MOBILE_TEST_AI=fixture` for deterministic native import tests, or `MOBILE_TEST_AI=live`
to exercise the configured OpenCode service with synthetic statements and an isolated database.
The latter makes real AI requests. `.github/workflows/android.yml` runs backend/mobile checks
and builds an Android test APK without production credentials.

## Project location

The active Finfolio app lives in the `Finace_tracker` repository. Run the Bun and Docker
commands below from this repository root. It was originally implemented in
the sibling `../portfolio_website` directory; that copy is retained for recovery, but development
should continue here.

The earlier Python API/CLI and Vite UI are archived on the `legacy/python-tracker` branch
(`git switch legacy/python-tracker`). Finfolio never connected to them.

When moving an existing local installation, retain its `.env` and encryption key to keep
using the same database and encrypted provider credentials. The Compose project name remains
`finfolio`, so existing named volumes are reused. Do not recreate the database to change folders.

## Status

| Area                                                                                                                                                                                                          | State |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Auth: invite-only sign-up, first user is admin, TOTP two-step, passkeys, rate limits                                                                                                                          | Done  |
| Self-service: name, password change, signed-in devices, "Forgot password" when email is set up                                                                                                                | Done  |
| Admin console: status overview, users and invitations, account recovery (sessions, two-step reset, password reset links), brokers & banks, categories, AI providers, activity log                             | Done  |
| Admin operations: security policy and sign-in history, import jobs, AI usage, cost and limits, provider health and fallback, backups, market data, storage retention, data packs, system info, optional email | Done  |
| LLM layer: opencode / OpenAI-compatible / Anthropic adapters, structured output                                                                                                                               | Done  |
| Extraction: PDF text layer, scanned-PDF rasterising, admin playground                                                                                                                                         | Done  |
| Accounts: bank, card, brokerage, wallet, CPF and SRS accounts; archive instead of delete when in use                                                                                                          | Done  |
| Portfolio: manual balance and holdings entries, net worth in the display currency                                                                                                                             | Done  |
| Investment activity and returns: every trade and dividend, realised gains by average cost, dividends per year                                                                                                 | Done  |
| Net-worth history: daily figures, an estimate at past market prices backfilled a year before the first entry, filterable by group                                                                             | Done  |
| Spending: manual transactions, monthly summary by category, transfers excluded, search and CSV export                                                                                                         | Done  |
| Spending trends by month and category, monthly budgets                                                                                                                                                        | Done  |
| Reconciliation: statement-period review, exact balance checks, protected entries and reopening                                                                                                                | Done  |
| Merchant rules: per-user text matching, automatic categorization and previewed application                                                                                                                    | Done  |
| Bulk editing: categories, merchant, notes, transfer/cleared status and reviewed deletion                                                                                                                      | Done  |
| Cash flow: recurring income/bills, reviewed transaction matching, 30/60/90-day forecasts and card statement payment tracking                                                                                  | Done  |
| Regular payments and income found in your transactions, ready to add to the forecast                                                                                                                          | Done  |
| Import pipeline: upload → background job → review & dedupe → commit, restart recovery, review reminders                                                                                                       | Done  |
| CSV import: column mapping with a preview, no AI needed                                                                                                                                                       | Done  |
| Daily FX conversion, combined net worth and investment account totals                                                                                                                                         | Done  |
| Hourly market prices for stocks, ETFs and crypto                                                                                                                                                              | Done  |
| Hide amounts: app-wide switch plus a per-card eye to show or hide one card                                                                                                                                    | Done  |
| Broker sync: Interactive Brokers through Flex Queries. Built from their documentation and simulated reports; not yet tried with a real account                                                                | Done  |
| Broker sync (Longbridge OpenAPI, moomoo OpenD)                                                                                                                                                                | Later |

The full database schema for the later phases already exists (`src/server/db/schema`).

## Importing statements

Imports share a process-wide FIFO queue with two worker slots. Each user may have up to
10 queued or running imports and 250 MiB of unpurged stored uploads; uploads exceeding
these budgets return 429 or 413 respectively. Retries use the same queue and outstanding
limit. The scheduled recovery task picks up persisted queued jobs after a restart.
These limits are fixed constants; no additional environment variables are required.

Before each import provider request, a database reservation counts estimated input tokens
(about one token per two characters of text, a flat 8,000 per image, and for any other
attachment one token per two bytes with a 4,096-token minimum) plus 16,384 response tokens
against any enforced monthly token limit. Provider-row locks serialize admission across
processes. Actual reported usage replaces the reservation atomically,
including failures with reported usage; failures without usage release it. Reservations
expire after ten minutes to recover from crashes. Actual usage can exceed the estimate;
monthly usage and admin reports show the actual tokens reported by providers.

Open **Imports** (or **Import statement** on an account), pick the account and drop a PDF
statement, a screenshot (PNG, JPEG or WebP, up to 20 MB) or a [CSV export](#csv-files). The file is stored under
`UPLOAD_DIR` and read in the background by the default AI provider. With opencode this is
`opencode-go/glm-5.3-flash`, which reads both text PDFs and images. Nothing is written to your
accounts until you review it:

- **Bank and card accounts:** every line becomes a transaction with a suggested category
  (merchant rules apply to uncategorised lines). The review checks that the opening balance
  plus the lines equals the closing balance, and the closing balance can be saved as the
  account balance on the statement date.
- **Investment accounts:** holdings and cash are saved together as what the account held on
  the statement date. Buys, sells, dividends and fees are listed separately.
- Lines that match something already recorded start unticked; same-day, same-amount lines are
  flagged. Committing is all-or-nothing, and the same statement line is never saved twice.
- The same file cannot be uploaded twice. **Discard** removes the upload and anything staged
  from it; records already saved stay.

### CSV files

CSV exports are read directly on this instance: no AI provider is needed and nothing leaves it.
After choosing the file, **Check the columns** shows what each column was taken to mean (date,
description, money out, running balance…) next to how the rows will be read. Correct anything
that is off, then review and save as with any other import.

- **What works:** bank and card transactions; for investment accounts, trades and dividends or a
  list of holdings. Files can use commas, semicolons or tabs, have lines above the column names,
  and be in UTF-8, UTF-16, GB18030 or Windows-1252. The limit is 2 MB and 2,000 rows.
- **Signs:** a card export that lists purchases as positive needs **Positive amounts are money
  out**, which is ticked when most amounts are positive.
- **Balances:** a running-balance column gives the opening and closing balance, but only when every
  line follows from the one before. Otherwise, or when a one-day file could be read in two ways, the
  import is saved without a balance check.
- **Categories** come from your merchant rules, since no AI reads the lines.
- The columns chosen for an account are remembered for its next file with the same layout.
- A holdings file saves no cash balance; add it to the entry on the account afterwards.

For local development, run opencode yourself with the same password as `.env`:

```bash
OPENCODE_SERVER_PASSWORD=<from .env> opencode serve --hostname 127.0.0.1 --port 4096
```

Compose installs opencode `OPENCODE_VERSION` (default 1.19.3, matching `@opencode-ai/sdk`).
Bump both together.

### Interactive Brokers sync

An investment account can fetch its own reports from Interactive Brokers, so there is nothing to
upload. The connection uses their Flex Web Service, which can only read reports. It cannot place
orders or move money.

1. In the Client Portal, open **Performance & Reports → Flex Queries** and create an **Activity Flex
   Query** for one account, with every field of these sections: Open Positions (Summary), Cash Report,
   Trades (Executions), Cash Transactions (Detail), Transfers and Corporate Actions. Choose format
   **XML**, period **Last 30 Calendar Days** and date format **yyyyMMdd**.
2. On the same page, turn on the **Flex Web Service** and create a token that lasts one year. Creating
   a new token cancels the previous one.
3. In Finfolio, open **Imports → Connect Interactive Brokers**, choose the account and paste the Query
   ID and the token.

Each sync appears under **Recent imports** as a report to review, with the same duplicate checks as a
statement. A report with nothing new is dropped. A newer report replaces one you have not reviewed
yet, unless the older one still has something the newer one leaves out. A line you skipped stays
skipped in later reports, and an amount you corrected keeps your correction, until the broker changes
that line itself.

- **Fetch a report every day** checks about once a day. Interactive Brokers prepares these reports
  after the trading day ends, so they show the previous day.
- **Save reports without asking** is off at first. When on, a report is saved straight away only if
  nothing is left to check: no warnings, no possible duplicates, no change to a line you skipped or
  corrected, and no entry for that day that you edited or imported yourself. Anything else waits for
  you.
- A report is refused when its account number does not end in the account's **last four digits**, so a
  wrong Query ID cannot fill the wrong account. Without those digits, the first report always waits
  for you, and saving it confirms the account for the next ones.
- An entry stands for everything the account held. If a holding or a cash balance in the report cannot
  be read, neither holdings nor cash are updated, and a warning says so.
- If the token expires or the query needs a change, the connection says what to do and daily syncing
  pauses until you save it again or a sync works.
- The token is encrypted with `APP_ENCRYPTION_KEY` and never shown again. Removing the connection
  deletes it; what was imported stays.

If there is a gap of more than 30 days between syncs, upload a statement for the missing dates.

## Checking statements and organizing spending

### Consolidated portfolio

Open **Portfolio** from the menu, **Overview → Investments → Portfolio**, or
**Accounts → Investments → Consolidated view**. The page combines the latest holdings and
cash entry from each active investment account, with one total in your display currency.
Matching securities are grouped by instrument (symbol and exchange); expand a holding to see
each broker's quantity, entry date, source and value. Different exchanges remain separate.

Search by symbol or company name, or filter to one broker. Cash has its own currency and broker
breakdown. The settings gear changes the display currency across portfolio totals. Missing
prices, exchange rates and account entries are labelled; incomplete portfolios have no allocation
percentages. Bank/card accounts and archived investment accounts are excluded. Restore an
archived broker under **Accounts → Archived** to include its holdings again.

### Investment activity and returns

**Portfolio → Activity and returns** lists every trade, dividend, interest payment, transfer and
charge from your imported statements, and adds up what they have returned:

- **Realised gain** compares each sale with its average cost, trading fees included. The average cost
  in the latest entry before the sale is used when there is one; otherwise it builds up from the
  purchases on record. A sale whose cost is not on record (for example a holding bought before your
  first statement, or one after a split or a transfer in) is counted as left out, never guessed.
- **Unrealised gain** starts from each account's latest entry and follows the trades made after it, so
  shares you have since sold are not counted twice. A holding whose number or cost is no longer known,
  or that has no price yet, is counted as left out.
- **Overall return** is unrealised gain + realised gain + dividends and interest − fees and tax
  charged separately. It is an amount, not a yearly percentage.
- Other currencies are converted at the latest exchange rate, not the rate on each day.
- Archived accounts keep counting towards past gains and income. The page is private to you and is
  not shown to workspace members.

### Adding and correcting holdings

Open **Accounts → an account**. **Update holdings** (or **Update balance**) edits its current
entry, including imported holdings. You can add or remove holdings and adjust quantities,
prices, average cost, market value and cash. Changing a quantity or price clears the previously
entered market value so it can be recalculated; enter an explicit market value to override that
calculation. Prices and monetary values retain their recorded decimal precision.

Use **Entry history → Add entry** for another date, or **Import statement** to upload an image
or PDF and review its extracted holdings before saving. Each history row shows its date,
Manual/Imported source and whether it currently determines the account value. **Edit** changes
that exact entry; date conflicts never overwrite another entry. Imported entries retain their
upload link and are marked **Adjusted** after editing; the import review still shows the original
extraction and points to the adjusted account data.

The delete button opens a review. Deleting an entry removes only its holdings and cash; uploaded
files and spending/trade records remain. If it was current, the latest remaining valid dated
entry becomes current. Editing and deletion reject changes based on stale data. Entry management
is available to the account owner in Personal view; archived accounts must be restored to edit.

Fixing mistakes:

- **Wrong symbol, exchange, currency or quantity:** edit the entry and change it. A holding is
  identified by symbol, exchange and currency, so a typo becomes its own listing and never
  blocks the correct one, for you or anyone else. A new entry that lists a holding in a different
  currency than the account's current entry is refused with the date of the entry to check.
- **Wrong type or name:** edit the entry. The correction applies to every one of your entries for
  that holding; if someone else on the instance holds it too, the shared label is left alone.
  Changing the type drops its market quote, since the type decides which market symbol is used.
- **Wrong date:** entries cannot be dated in the future, so a mistyped year cannot become the
  current entry for good. Edit the date, or delete the entry.
- **Sold everything:** record a new entry with a cash balance (0 if empty). Deleting the latest
  entry instead brings back the one before it.
- **A market price that looks wrong:** a quote more than ten times away from the statement price
  is ignored and the overview names the holding, which usually means its symbol, exchange or
  type is off (Bitcoin entered as a stock picks up the "BTC" ETF).

### Removing individual imported rows

Open **Imports → a completed import**, then use the trash button beside a saved holding, cash
balance, transaction or trade. The review shows the saved row and explains its effect before
**Remove row** confirms deletion. The upload and original extraction stay available, and the row
is marked **Removed**. Before saving an import, uncheck rows to exclude them instead.

Removing a holding or cash row updates only that dated entry. Removing its last row also removes
the empty entry, so the latest remaining entry becomes current. Removing a spending transaction
or trade does not change the saved holdings or balances. Reconciled spending transactions are
protected; changed holdings must be managed through **Entry history → Edit**. Ownership, archived
accounts and stale reviews are checked again at deletion. There is no automatic undo; add any
replacement manually.

If you remove an account with financial history, it is archived and retains its imports. Adding
the same broker again creates a separate account; it does not move that history. Open an old
import and choose **Restore original account**, or restore it under **Accounts → Archived**, to
manage its rows again. A genuinely deleted account's uploads remain reference-only. Restoration
never merges another account or moves its records.

### Checking spending

- **Reconciliation:** open a bank, card, cash or wallet account and choose **Reconcile statement**.
  Enter the inclusive statement dates, currency, opening balance before the first day and closing
  balance after the last day. Review every transaction against the statement. Transfers count in
  this check; other currencies are checked separately. Credit-card amounts owed are negative.
  Finish only when opening balance plus signed transactions equals closing balance exactly.
  Reconciled entries are cleared and protected against changes to their amount, date, account,
  currency, description or cleared status, and against deletion. Adding or moving an entry into
  that period is also blocked. Category, merchant, transfer labels and notes stay editable.
  Choose **Reopen** on the account to unlock a period; entries retain their cleared status.
  Reconciliation verifies the spending ledger and does not update portfolio balance snapshots.
- **Merchant rules:** in **Spending → Merchant rules**, add text to match in a merchant or
  description and choose a category. Matching ignores case and repeated whitespace and treats
  wildcard characters literally. Longer patterns win; ties use the oldest rule, then its id.
  New uncategorised, non-transfer entries use the rules automatically. Select existing entries
  and choose **Apply rules** to review and confirm suggested categories. Manual choices,
  including categories deliberately cleared through editing, are preserved.
- **Bulk edits:** select up to 500 visible transactions in Spending and choose **Bulk edit**.
  Fields default to keeping their existing values; selecting a blank value clears that field.
  Bulk deletion has a separate review step. Each operation succeeds for the whole selection or
  leaves every entry unchanged. Refresh a preview if another edit changes its underlying data.
- **Search and export:** type in **Search every month** to find transactions by description,
  merchant or note across all months (newest 500 matches; account and category filters still
  apply). **Export CSV** downloads the transactions currently listed. Text that a spreadsheet
  would treat as a formula is prefixed with `'`.
- **Trend:** the chart shows money out for the last 6 or 12 months, for everything or one category
  (subcategories included). Choose a month to open it. The average covers finished months only.
- **Budgets:** set a monthly limit for all spending or for a category, which includes its
  subcategories. The same amount applies to every month. Budgets are private to you, count money
  out as shown in the monthly overview (refunds are money in), and warn from 90%.
- **Other currencies:** the overview's spending card converts every currency into your display
  currency at the latest exchange rate; a currency without a rate is named instead of counted.
  The Spending page keeps each currency's totals separate.

The new reconciliation schema is applied by the existing startup migrations. No additional
configuration is required.

## Recurring bills, cash flow and card payments

Open **Cash flow** from the menu. Add a recurring item for a bank or cash account,
using a positive amount for income and a negative amount for a bill. Choose a weekly,
monthly or yearly cadence, the first due date and an optional final date. Monthly
dates remain anchored to the original day (31 January → the last day of February →
31 March); annual leap-day items use 28 February in non-leap years. Plans never post
transactions or change saved account balances. Pause an item to exclude it; to change
its amount or cadence, pause it and create a replacement. Removing a plan removes
its review decisions, while recorded transactions remain.

The **30/60/90-day forecast** keeps each account in its native currency. Its starting
estimate is the latest recorded closing cash balance plus transactions posted after
that date through today, including transfers. It then applies outstanding recurring
items and card bills. Record a balance in the account currency to enable projected
totals; missing balances are never treated as zero. Old balances are flagged as stale.
Only entered plans are forecast: this is not a prediction of unrecorded spending.
Overdue recurring items from the past 90 days are reserved today; older occurrences
are outside the review window. Paused and archived accounts' recurring items are excluded.

Under **Match recorded payments**, review suggestions with the same account,
currency and signed amount, posted within seven days of the due date. Confirm the
correct transaction to remove that planned occurrence from the forecast. A recorded
transaction can match only one occurrence. **Skip** excludes just that occurrence;
**Clear decision** restores it. Financial edits that no longer match, or deletion of
the matched transaction, restore the expected occurrence. Variable-amount payments
can be handled by skipping the expectation once the actual amount is recorded.
Until a suggestion is confirmed, a posted payment and its expectation can both affect
the estimate; review matches before relying on the forecast.

### Regular payments found for you

**Cash flow → Regular payments found** lists payments and income that keep coming back in your
transactions: the same payee, account and direction every week, month or year. Monthly payments need
three occurrences, weekly four and yearly two; a payment that has stopped drops off. Bills with a
changing amount show their recent average. **Add** opens the recurring-item form filled in, so you can
correct it before saving, and **Dismiss** hides a payment for good. Card subscriptions are listed for
information only, because the forecast already counts them in the card's bill. A plan covers one
payment, so several subscriptions with the same payee are added one by one. Payments in another
currency than the account's are not listed, because plans are in the account's currency. Detection
runs on your own server with fixed rules; nothing is sent to an AI provider.

### Is a credit-card bill paid off?

Use **Cash flow → Credit-card bills**, or open a credit-card account under **Accounts**:

1. Select its **Payment bank**, an owned checking/savings account in the same currency.
   This is a tracking link, not an institution connection or a direct-debit instruction.
2. **Add statement bill** with the statement closing date, payment due date and full
   positive statement balance, including carried debt. A zero bill is also allowed.
   When you import a card statement, its review screen offers to record the bill for you:
   the closing date, printed due date and closing balance are filled in for you to check, and
   the bank you choose becomes the card's payment bank. A due date that is not printed is never
   worked out, and neither is the amount of a statement in another currency than the card's. The
   current account balance alone does not establish bill status.
3. Import or record the bank debit and matching card payment credit. Mark them as
   transfers and confirm their pair under **Spending → Transfers**. They remain
   excluded from spending totals.

The bill shows **Unpaid**, **Partially paid**, **Paid off**, or **Overdue**, together
with paid and remaining amounts and the payoff date (including a late-payment label).
Only confirmed transfers from that bill's payment bank to the card, credited strictly
after its closing date and no later than today, count. Both sides must be posted,
have the expected signs and share the bill currency. Refunds, unpaired payments and
payments from another bank do not automatically settle it. Unlinking or deleting a
payment, or editing its financial fields, updates the status on refresh. Changes made
elsewhere refresh on focus and every 30 seconds while these screens are open.

Newer statement balances include carried debt, so only the **latest statement per
card** reserves its remaining amount in the bank forecast. A later confirmed payment
can satisfy an older outstanding statement as well; overlapping statement balances
are not added together. A new payment-bank selection affects new bills; existing bills
retain their original bank. Removing a bill preserves transactions and transfer links.
Accounts referenced by plans or billing settings are archived rather than deleted;
archived bank/card accounts are excluded from forecasts. These features are personal
and do not expose plans, payment-bank settings or bills to shared-workspace viewers.

The schema is installed by the normal startup migrations. No new configuration or
external service is required.

## Quick start (local development)

```bash
cd /path/to/Finace_tracker
cp -n .env.example .env       # keep an existing .env; fill in secrets for a new install
bun install
docker compose up -d db       # Postgres on 127.0.0.1:${POSTGRES_PORT:-5432}
bun run dev                   # migrations + default data are applied on boot
```

For a new instance, generate a separate setup token with `openssl rand -base64 32` and set
`SETUP_TOKEN` in `.env` before starting the app. Open http://localhost:3000 and enter that token
on `/setup` to create the admin account. With no token configured, first-admin registration is
disabled. Remove `SETUP_TOKEN` from `.env` after setup and restart; existing accounts and
invite-based registration do not need it. Never reuse your auth or encryption keys as the setup
token, or put the token in a URL.
With `REQUIRE_TWO_FACTOR=true` (the default) everyone must enrol an authenticator app before the
rest of the app unlocks. Set it to `false` to choose instead under **Admin → Security** (everyone,
admins only, or not required).

## Running everything in Docker

```bash
opencode auth login           # on the host, once — signs in to your opencode Go subscription
docker compose up -d --build  # db, opencode, app, nightly backup
```

| Service       | Purpose                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `db`          | Postgres 17, volume `pgdata`                                                                                      |
| `opencode`    | `opencode serve`, headless, all tools disabled, basic-auth protected. Mounts your host `auth.json`                |
| `app`         | Next.js standalone server. Runs migrations and seeding on start                                                   |
| `backup`      | Database and statement files once a day into `./backups`, restore-tested weekly, optional encrypted off-site copy |
| `cloudflared` | Optional (`--profile tunnel`). If you already run a tunnel, point it at `http://<host>:3000`                      |

Set `BETTER_AUTH_URL` to the public Cloudflare hostname in production so cookies and passkeys
work. Putting Cloudflare Access in front of `/admin` is a cheap extra layer.
The authentication library's `/api/auth/admin/*` endpoints are disabled; account management
uses the app's enrolled, audited admin procedures. User impersonation is disabled, including
sessions created by older versions of that feature.

Password-reset requests are limited per client address across app processes and restarts:
5 link requests and 10 completion attempts per minute. Missing client addresses share a bucket.
As with Better Auth's sign-in limits, your reverse proxy must overwrite `X-Forwarded-For` with
the real client address and prevent direct public access to the app port. Invalid, expired,
revoked or already-used reset tokens never trigger password hashing.

### Data privacy and operator access

This app does not provide end-to-end encryption against its operator. Admins can download
database backups containing every user's financial records, and account-recovery controls can
reset passwords and two-factor enrollment. Backup downloads and recovery actions are audited.
Uploaded statement files and local backups are not encrypted by the application; protect the
host volumes and backup storage with disk encryption and restricted access. Off-site copies are
always encrypted (see [Backups and restore](#backups-and-restore)).

Uploading a statement sends its text or images to the configured AI provider and, on failure,
may send it to the configured fallback. Review those providers' retention policies before using
real financial documents. Stored provider API keys are encrypted separately using
`APP_ENCRYPTION_KEY`; that encryption does not cover financial records or uploads.

If someone forgets their password or loses their authenticator, an admin opens
**Admin → Users → Manage** to create a single-use password reset link (valid 24 hours, served at
`/reset/<token>`) or reset their two-step setup. Both sign the person out everywhere and are
recorded in **Admin → Activity log**.

### Optional email

Without email, invite and reset links are shown to the admin to hand over. To send them instead,
to let people reset a forgotten password themselves, to warn them about sign-ins from a new device
and to remind them about statements waiting for review, add an SMTP server to `.env` and restart:

```bash
SMTP_URL=smtps://user:password@smtp.example.com:465
SMTP_FROM="Finfolio <finfolio@example.com>"
```

**Admin → System → Send me a test email** checks the settings.

With email set up, **Forgot password?** on the sign-in form emails a reset link to the address
entered, if an account uses it. The page answers the same way either way, so it cannot be used to
find out who has an account. A requested link works once within an hour and signs the person out
everywhere; each person can ask for one every five minutes, and each request is recorded in
**Admin → Activity log**. Imports that have waited a week for review are mentioned once in a
daily reminder email to their owner.

### Your account

**Settings** lets everyone change their name and password, and lists the devices signed in to
their account with how and when they signed in. Any other device can be signed out there, or all
of them at once; changing the password signs the others out by default. Email addresses are
changed by an admin.

### Language

Finfolio speaks English and Simplified Chinese (简体中文). Switch with the **EN · 中文** control
in the sidebar, the phone menu, **Settings → Language**, or the top of the sign-in and setup pages.
The choice is remembered per browser in the `finfolio-locale` cookie, so it applies before
signing in too. Preset categories are shown in the chosen language; names you type (accounts,
workspaces, your own categories) stay as entered. Amounts keep one format (S$1,234.50) in both
languages; dates follow the language (29 Oct 2026 / 2026年10月29日).

Interface copy lives in `src/i18n/messages/<language>/<area>.ts`: client components read it with
`useT()` from `~/i18n/client`, server components with `await getT()` from `~/i18n/server`. Each
Chinese file is typed against its English counterpart, so a missing or extra key fails
`bun run check`. Terminology for Chinese is fixed in `src/i18n/GLOSSARY.md`.

### Backups and restore

Once a day the `backup` service (`docker/backup/`) writes to `./backups`, which the app also mounts
(`BACKUP_DIR`):

- `finfolio-YYYYMMDD-HHMMSS.dump`: the database.
- `finfolio-uploads-YYYYMMDD-HHMMSS.tar.gz`: the uploaded statement files, on days they changed.

**Admin → Data** lists them, downloads them (each download is logged) and can ask for one now; the
service picks the request up within a minute. Dumps older than `BACKUP_RETENTION_DAYS` are removed,
but the newest always stays. A statement archive stays for as long as a remaining dump needs it.

Every `BACKUP_VERIFY_DAYS` (7) the service restores the newest dump into a throwaway Postgres
server inside its own container and counts what came back. The live database is not touched. A
failed test shows on the admin status page.

To restore, stop the app, load the database, unpack the statement files and start it again. Use the
last statement archive made at the same time as the dump or before it; it can be much older, because
one is only made when the files change:

```bash
docker compose stop app
docker compose exec -T db pg_restore --clean --if-exists -U finfolio -d finfolio \
  < backups/finfolio-YYYYMMDD-HHMMSS.dump
docker compose run --rm --no-deps -T --user root --entrypoint tar app -xzf - -C /app/data \
  < backups/finfolio-uploads-YYYYMMDD-HHMMSS.tar.gz
docker compose start app
```

Backups do not contain `APP_ENCRYPTION_KEY`; keep your `.env` with them or stored API keys and
broker tokens cannot be decrypted.

#### Off-site copy

Backups on the same machine do not survive losing it. The service can also send each file to any
[rclone](https://rclone.org/overview/) destination (S3, R2, Backblaze, Google Drive, a NAS…),
encrypted with [age](https://age-encryption.org) first. It refuses to send anything unencrypted.

```bash
# 1. Make a key pair. Store the printed private key OFF this machine, e.g. in a password manager.
docker compose run --rm --no-deps --entrypoint age-keygen backup
# 2. Set up a destination, here one called "r2".
docker compose run --rm --no-deps --entrypoint rclone backup config
# 3. In .env, then `docker compose up -d backup`:
BACKUP_REMOTE=r2:finfolio-backups
BACKUP_AGE_RECIPIENT=age1...   # the public key from step 1
```

Decrypt a file with `age -d -i key.txt -o finfolio.dump finfolio-….dump.age`. Without the private
key the off-site copies are unreadable, also to you. Files are never removed off-site; set a
lifecycle rule at the destination if you want old ones to expire.

After updating from a version without `docker/backup/`, run `docker compose up -d --build` once.

### Housekeeping

The app runs a few timers in-process: provider health checks every 6 hours (switch off on
**Admin → AI providers**), exchange-rate refresh every 12 hours, security prices every hour
(switch off on **Admin → Data → Market data**), and a daily clean-up of uploaded statement files
when a retention period is set on **Admin → Data → Storage**. Only files whose imports are
finished are deleted; the transactions they produced stay.

Every 6 hours each person's net worth is saved for the day (`networth_snapshot`; the day's last
run wins) for the overview chart. Before the first saved day, the chart is estimated from account
entries valued at past daily closes (`price_history`), fetched daily and when the overview opens,
back to a year before someone's first entry. Before an account's first entry it assumes the
holdings in that entry were already held, and marks those days as backfilled, because purchase
dates and cost prices are unknown. Price lookups follow the market data switch. Every 5 minutes,
imports a restart interrupted are marked failed so their owner can read them again, and uploads
that never started reading are started.
Every hour, [Interactive Brokers connections](#interactive-brokers-sync) that were last tried about a
day ago are synced. With email set up, a daily run sends the review reminders described above.

## Architecture

```
src/
  presets/                 Default data packs (currencies, institutions, categories) — plain data
  server/
    auth/                  Better Auth config, invitation tokens, session helpers
    db/
      schema/              One file per domain: auth, catalog, finance, ingest, market, ai
      seed/ bootstrap.ts   Idempotent seeding; migrate + seed on boot
    lib/
      access.ts            Access scope — every per-user query goes through it
      secrets.ts           AES-256-GCM for API keys at rest
    modules/
      llm/                 Provider-agnostic interface + adapters (opencode, ai-sdk)
      extraction/          Zod output schema, prompt builder, PDF/image preparation
      accounts/            Ownership checks shared by the finance routers
      portfolio/           Holdings loading, valuation, FX conversion and snapshot writes
      imports/             Upload storage, background extraction runner, staging and dedupe
      brokers/             Interactive Brokers reports: fetching, reading and staging them
    api/routers/           tRPC routers: accounts, portfolio (holdings, net worth),
                           spending (transactions), imports (review and commit),
                           catalog, settings, admin/*
  components/ui/           Design-system primitives
  app/(auth) app/(app)     Route groups: sign-in flows vs the signed-in shell
```

### Decisions worth knowing

- **Defaults are data, the database is the source of truth.** Preset packs seed by stable `key`
  with insert-only semantics, so admin edits and removals survive upgrades. Self-hosters can supply
  their own pack via `PRESET_FILE=/path/pack.json` (validated by `src/presets/types.ts`), or add a
  built-in pack under `src/presets/<country>/`.
- **Removing is archiving** when something still references a row (institutions with accounts,
  categories with transactions). Archiving a category asks where its transactions should go.
- **The LLM never writes to finance tables.** Extraction returns schema-validated JSON. The import
  pipeline stages it for review, dedupes it (file hash → row fingerprint → fuzzy match) and only
  then commits. Category keys are a dynamic enum of the active categories, so the model cannot
  invent one.
- **Scanned PDFs are rendered to page images**, because most vision models accept images but not
  PDFs. PDFs with a text layer send the text instead, which is cheaper and more accurate.
- **Personal ownership, explicit workspace sharing.** Every financial row has `owner_id`; reads go through
  `readableAccount(scope, ownerId, accountId)`. Personal scope is the default; an explicit
  `workspaceId` selects only accounts granted to that audience. Owner-scoped settings, rules,
  uploads, and credentials never inherit workspace access.
- **Money is `NUMERIC`**, surfaced as strings; each row keeps its original currency and conversion
  to the display currency happens at read time.
- **Spending and net worth are separate flows over shared accounts.** Transactions record money in
  and out (`spending` router). Balances and holdings are point-in-time snapshots per account
  (`portfolio` router); net worth is the latest snapshot of every open account. Re-entering a date
  replaces that day's manual snapshot.
- **Balance freshness.** Each account shows its snapshot date; balances more than 45 calendar
  days old are marked stale to allow for monthly statements. A snapshot dated D includes
  transactions posted on D (end-of-day). Net worth uses mixed snapshot dates and does not
  adjust the total for transfers. Confirmed transfers warn when only one included account's
  snapshot reflects its side: sender updated alone means temporarily missing money; receiver
  updated alone means double counting. Each side retains its own currency and amount. Both
  accounts must be readable, active, have recorded balances, and count toward the current total
  (including the CPF/SRS setting); workspace notices require both accounts to be shared.
- **Blank entries do not replace holdings.** A manual holdings or balance entry must contain at
  least one holding or cash balance. To explicitly record an empty account, enter a cash balance
  of `0`. Older blank entries are ignored when selecting current holdings. Imported statements
  retain their statement dates; the review explains when a newer account entry will remain
  current, both before and after saving. If no statement end date was read, choose an **As of**
  date before saving balances, holdings or trades. Saving another statement entry for the same
  account and date replaces that date's statement holdings and balances; the review warns before
  saving, and existing transactions and trades remain saved.
- **Currency conversion for complete totals.** The overview converts holdings and cash into the
  display currency with daily reference rates from [Frankfurter](https://frankfurter.dev/).
  Rates refresh on demand, are cached for an hour, and persist in `fx_rate` for use during an
  outage. Only the display currency is sent to the provider; no balances or account details leave
  the app. Each broker shows one combined total. The gear in the Net worth or Investments card
  opens the display-currency setting, which updates all portfolio totals together. The overview
  shows the rate date. Missing rates or prices explicitly mark totals as partial and hide an
  incomplete investment allocation. No API key or additional configuration is required.
- **Net-worth history.** Every 6 hours the overview's net worth is saved for the day, and the
  overview charts it. Days before the first saved figure are estimated from account entries:
  on each entry date, every open account's latest entry at its recorded values. Estimated stretches
  are dashed. Past figures are converted at the latest exchange rates, so changing the display
  currency keeps the history. The chart covers personal accounts only.
- **Market prices between statements.** Stocks, ETFs and crypto in each account's latest entry
  are priced hourly from Yahoo Finance's public chart endpoint, so net worth follows the market
  instead of waiting for the next statement. **Refresh prices** on the overview fetches them on
  demand (cached for ten minutes). The overview shows how many holdings use market prices, when
  they were quoted and the move since the previous close. A quote is only used when it is at
  least as recent as the entry, so a newer statement always wins over a stale price. Share quotes
  must be in the currency the holding was recorded in, which stops a ticker that maps to another
  listing from revaluing it; coins are priced in USD and converted. Funds, bonds, options and
  unrecognised exchanges keep their statement price unless an admin sets a Yahoo symbol in
  `security.provider_symbols`. Only ticker symbols are sent; switch the feed off on
  **Admin → Data → Market data**. No API key is required.
- **CPF and SRS sit apart from investments.** CPF balances are entered per sub-account
  (Ordinary, Special, MediSave, Retirement); SRS accounts hold cash and securities like a
  brokerage. The overview shows them in their own sheet with an interest estimate and this
  year's SRS top-ups (imported deposits) against the S$15,300 cap. They count toward net worth by
  default; untick "Count CPF and SRS in net worth" under the display gear to leave them out. An
  existing `Retirement` account can be switched to `SRS` from its Edit drawer without losing
  holdings. The Portfolio page includes SRS holdings, tagged, and shows unrealised gain wherever
  an average cost was recorded. CPF and SRS come with the Singapore preset (`DATA_PRESET=sg`); a
  custom `PRESET_FILE` turns them on with `"features": { "cpfSrs": true }`. With them off, new CPF
  and SRS accounts can't be added, but existing ones stay visible and always count toward net
  worth.
- **Hiding amounts.** **Settings → Privacy → Hide amounts**, or the eye beside your name (in the
  header on phones), turns every balance, total, quantity and transaction amount into a row of
  dots, so neither the digits nor their length show. Percentages, dates and unit prices stay
  visible. Each card that shows money has its own eye to show or hide just that card; flipping
  the main switch resets every card. The main switch and the overview, portfolio, accounts and
  spending cards are saved to your account, so they follow you to other devices; a card on one
  account or workspace applies to that record only and lasts until you reload. If a save fails,
  the screen stays as you set it and Settings says it wasn't saved. It is a screen-privacy aid, not access control: the figures are still sent to
  the browser. Statement review and the reconcile drawer stay unmasked because they are for
  checking numbers.

## Scripts

| Command                  |                                                                       |
| ------------------------ | --------------------------------------------------------------------- |
| `bun run dev`            | Dev server                                                            |
| `bun run db:generate`    | Generate a SQL migration after editing the schema                     |
| `bun run db:migrate:run` | Apply migrations (also done on boot)                                  |
| `bun run db:seed`        | Insert missing defaults (also done on boot)                           |
| `bun run db:studio`      | Drizzle Studio                                                        |
| `bun run check`          | ESLint + TypeScript                                                   |
| `bun run test`           | Security and behavior regression tests (no live database or AI calls) |
| `bun run e2e`            | Browser test of the production build (see below)                      |
| `bun run format:check`   | Check formatting of the active application                            |
| `bun audit`              | Audit the installed dependency versions                               |

If a Bun launcher substitutes Bun for Node and Next.js build workers fail, run
`node node_modules/next/dist/bin/next build` with Node 22. Docker already runs Next.js on Node.

The browser test signs up, imports a CSV statement, reviews and saves it, then opens every main page
and fails on any browser error. It **drops and recreates its database on every run**, so it only
accepts one whose name ends in `_e2e`:

```bash
docker run -d --rm --name finfolio-e2e -p 127.0.0.1:5544:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine
bun run build
E2E_DATABASE_URL=postgresql://postgres:postgres@localhost:5544/finfolio_e2e E2E_CHANNEL=chrome bun run e2e
docker stop finfolio-e2e
```

`E2E_CHANNEL=chrome` uses the Chrome you already have; without it, run
`bun x playwright install chromium` first.

See [architecture and maintenance](docs/architecture.md) for module boundaries and verification.

### Shared workspaces

Open **Workspaces** in the sidebar (also linked from Settings) to create a Family, Fund, or Other
workspace. Each user can belong to several workspaces. These purposes are labels; all use the same
membership and account-sharing permissions:

- **Owner:** manages workspace settings, invitations, member roles, and ownership transfer;
  can revoke any account share.
- **Member:** views shared accounts and shares/unshares their own accounts.
- **Viewer:** views shared accounts without sharing accounts or managing membership.
- Financial edits, snapshots, reconciliation, merchant rules, and imports remain restricted to
  the account owner in Personal view. Workspace ownership does not grant financial write access.

Use **Sharing & members** to choose accounts and generate an email-bound invitation link. Links
are handed over directly, work once, and expire after seven days; no outgoing email is needed.
Existing users sign in and explicitly join. New users can register from the workspace invitation
and join as a normal app user, then complete the existing two-factor enrollment requirement.
Reissuing or revoking an invitation invalidates the old link. Ownership transfer revokes pending
invitations. A member must receive a new invitation after being removed.

Everyone in a workspace sees all of its shared accounts, including their balances, holdings and
transaction history. Use separate workspaces for separate audiences. Account sharing does not
share uploaded statements, passwords, API keys, or other private accounts. Demoting a member to
Viewer, removing them, or leaving deletes their shares. Deleting a workspace retains personal
accounts and financial history. Owners must transfer ownership or delete the workspace before
leaving. The account owner can always stop sharing; the workspace owner can also revoke shares.

Personal and shared routes/query keys are separate. The workspace selector returns to Personal
view or switches audience. Membership and account grants are checked by the server on every
financial request; visible shared pages refresh every 15 seconds and on window focus. Shared
account detail pages are read-only, including for their owner; edit from Personal view.

The dashboard counts each account once, omits archived accounts from combined value, uses the
workspace display currency, and reports missing FX rates and unpriced holdings. Spending remains
grouped by its original currency and excludes marked transfers. Snapshot dates can differ among
accounts.

**Fund extension:** a Fund workspace currently provides shared portfolio visibility. Its totals
represent whole accounts, not an investor's stake. The reusable foundation is `workspace`,
`workspace_member`, and `workspace_account_share`, with centralized membership permissions in
`src/server/modules/workspaces/permissions.ts` and account reads in `src/server/lib/access.ts`.
Future contributions, withdrawals, investor allocations, and per-investor reports should be
separate workspace-scoped records with their own permissions; do not infer capital ownership
from a login, account `ownerId`, or workspace role. See [workspace design](docs/workspaces.md).

The additive migration runs on application startup; it creates no default memberships or shares.
Existing records remain private. Run `bun run check`, `bun run test`, and `bun run build` to verify
changes. Tests apply the migration chain to disposable Postgres-compatible databases and exercise
sharing isolation, invitations, revocation, role changes, ownership transfer, and read-only UI.

`bun run build` explicitly launches the Next.js compiler with Node. Bun remains the package
manager and test runner. The Snap Bun wrapper on some Linux systems removes NVM Node from
`PATH`, causing Next workers to fall back to Bun and fail during page collection. With that
installation, preserve the normal Node path by invoking the Bun binary directly, for example:
`/snap/bun-js/current/_bun/bin/bun run build`.
