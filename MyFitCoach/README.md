# MyFitCoach

MyFitCoach connects Fitbit and Google Health to ChatGPT for personal fitness coaching. It runs as an owner-private ChatGPT Sites plugin. ChatGPT can use the existing Notion plugin alongside it to read training context and save approved summaries, plans, and decisions.

## Using MyFitCoach

Select **MyFitCoach** in a ChatGPT web conversation. Use the same ChatGPT account on another device to access the private plugin. The hosted sync runs with the setup Mac off. Native mobile app support still needs a live check.

Try asking:

- “What were my Fitbit stats yesterday? Include steps, distance, calories, and when they synced.”
- “Did Fitbit record badminton yesterday? Show the session length and available heart-rate details.”
- “Compare my sleep, HRV, and resting heart rate over the last seven days.”
- “Sync my Fitbit data now, then tell me which readings are available today.”
- “Estimate this meal from my photo and show me the Google Health entry before saving.”

For meals, ChatGPT shows the proposed food, portion, meal time, calories, and macros. Confirm the draft in that chat to save it to Google Health. ChatGPT may also show an in-chat action approval. The Site receives the approved values and the estimate label. The photo stays in ChatGPT. Treat custom food entries as final after confirmation. Google does not support editing their nutrition fields. [Google Health nutrition guide](https://developers.google.com/health/data-types/nutrition) · [ChatGPT app approvals](https://help.openai.com/en/articles/20001495-managing-app-permissions-in-chatgpt)

The writer resolves a serving unit from Google Health's measurement catalog before sending an explicit serving amount. [Google Health serving fields](https://developers.google.com/health/reference/rest/v4/users.dataTypes.dataPoints#serving)

## How the data flows

```mermaid
flowchart LR
    Fitbit["Fitbit and Google Health app"] --> Google["Google Health API v4"]
    Google -->|"Read and reconcile"| Site["Private Sites Worker"]
    Site -->|"Save and refresh"| D1[("Private D1 database")]
    D1 -->|"Read saved data"| Site
    Site <-->|"MCP tools"| ChatGPT
    ChatGPT <-->|"Existing Notion plugin"| Notion
    Site -->|"Owner-confirmed meal entry"| Google
```

- **Google Health** holds the source measurements and food logs.
- **Sites** runs the OAuth refresh, sync, and MCP service. The hourly job and **Sync Fitbit data now** refresh the last three calendar days. The Site’s **Sync Fitbit activity** button backfills up to 31 days of activity and workouts. Other metrics use their configured sync windows.
- **D1** holds reconciled rollups, supported sessions and samples, and meal drafts. ChatGPT read tools query this database and include sync timestamps. Today’s totals can change as the Fitbit syncs.
- **Notion** holds long-term context and approved summaries. ChatGPT uses its separate Notion plugin for user-approved reads and writes.

The Site keeps the latest **90 calendar days**, including today, in **Asia/Kolkata**. Syncs and the daily cleanup remove expired Site rows. The read tools exclude expired rows before cleanup runs. Google Health and Notion retain their own records. [Google Health read-only sync lifecycle](https://developers.google.com/health/data-management#the_read-only_sync_lifecycle)

## Tool reference

Read tools use inclusive `start_date` and `end_date` values in `YYYY-MM-DD` format. They default to a seven-day window and accept up to 31 days per call. A missing measurement, recorded zero, unsynced date, and missing permission have distinct meanings.

| Tool | Data or action |
| --- | --- |
| `get_daily_activity` | Steps, distance, total calories, active minutes, active zone minutes, floors, sedentary time, and swim stroke counts |
| `get_workouts` | Sport, start and end time, elapsed and active duration, calories, distance, steps, average heart rate, zones, and available sport-specific stats |
| `get_sleep` | Sleep sessions and stages, derived sleep efficiency, sleep temperature, oxygen saturation, and breathing rates |
| `get_hrv` and `get_resting_heart_rate` | Daily and interval HRV summaries and daily resting heart rate |
| `get_heart_rate` | Daily minimum, average, and maximum heart rate |
| `get_cardio_fitness` | Daily, running, and measured VO₂ max when available |
| `get_body_composition` | Weight and body fat recorded in Google Health |
| `get_recovery_summary` and `get_health_summary` | Combined measurements for coaching context |
| `get_data_availability` | Fitbit Air metric coverage, grant status, latest stored dates, and device sync time where available |
| `get_irregular_rhythm_notifications` | Notifications recorded by Google Health, subject to the dedicated permission |
| `get_nutrition` | Saved food and hydration entries |
| `sync_fitness_data` | Refresh the latest three days in the private datastore |
| `prepare_meal_log` | Create a private meal draft for review in chat |
| `confirm_meal_log` | Save the approved draft to Google Health and return the saved record ID |

The integration covers [Google’s 23 Fitbit Air data types](https://developers.google.com/health/data-types/device-compatibility). Data availability varies with device usage, recordings, and granted scopes. Session maximum heart rate needs a separate telemetry lookup and is currently unavailable from the workout tool. [Google Health workout fields](https://developers.google.com/health/data-types/workouts)

## Set up a private deployment

### Build and publish

The Worker uses JavaScript ES modules, SQLite migrations, and the Sites MCP protocol. Use Node.js 22.13 or later for the local SQLite integration tests and Python 3.9 or later for the OAuth check.

```sh
cd MyFitCoach
npm test
cp .openai/hosting.example.json .openai/hosting.json
# Set project_id in .openai/hosting.json to the ID of your private Site.
npm run build
npm run validate
```

Publish through ChatGPT Sites using **Just me** access. Sites applies the migrations and provisions the `DB` binding. Complete Google setup below, then install the provisioned plugin and verify the live tools in a fresh ChatGPT web conversation. [Site-hosted MCP setup](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)

### Connect Google Health

1. Open [Google Auth Platform Personal-mode setup](https://console.cloud.google.com/auth/overview/personal) with the account linked to Fitbit. Create a **Personal mode** project and a **Web application** OAuth client. Enable the [Google Health API](https://console.cloud.google.com/apis/library/health.googleapis.com) in that project.
2. Register `http://127.0.0.1:8765/` as the authorized redirect URI for the one-time local consent flow. Select the AI-powered agent option if shown. Download the client JSON as `client_secret_personal.json`. Git ignores that filename.
3. Run the local read-only check. Approve access in the browser and verify that the script can refresh access and find a step rollup. The default output reports availability only. [Google OAuth audience modes](https://support.google.com/cloud/answer/15549945) · [Google Health API setup](https://developers.google.com/health/setup)

```sh
SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret_personal.json
```

4. In [ChatGPT Sites](https://chatgpt.com/sites), go to **MyFitCoach → More actions → Settings**. Add the following private runtime values. Open `/admin/identity` on your signed-in Site to get the owner ID. [Sites settings](https://learn.chatgpt.com/docs/sites/managing-a-site#configure-runtime-environment-values)

| Variable | Value |
| --- | --- |
| `MYFITCOACH_OWNER_USER_ID` | The ID returned by the signed-in Site’s `/admin/identity` endpoint |
| `GOOGLE_HEALTH_CLIENT_ID` | Personal-mode OAuth client ID |
| `GOOGLE_HEALTH_CLIENT_SECRET` | Enabled Personal-mode OAuth client secret |
| `GOOGLE_HEALTH_REFRESH_TOKEN` | Refresh token from the approved Google consent flow |
| `MYFITCOACH_LIVE_GOOGLE_HEALTH` | `true` to enable live reads and sync |
| `MYFITCOACH_NUTRITION_WRITES` | `true` to offer meal drafts and owner-confirmed writes |

Mark the owner ID and Google credentials as **Secret**. The local helper copies one value at a time on macOS. Paste each value directly into its matching Site secret before running the next command. Clear the clipboard when you finish. Use `--full-fitbit` for the full read scope set and add `--nutrition-write` only when enabling meal writes.

```sh
python3 scripts/check_google_health.py client_secret_personal.json --copy-hosted-secret client_id
python3 scripts/check_google_health.py client_secret_personal.json --copy-hosted-secret client_secret
SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret_personal.json \
  --full-fitbit --nutrition-write --copy-hosted-secret refresh_token
```

5. Republish the private Site to apply the settings. Run **Sync Fitbit activity** once for the initial backfill, then check `get_daily_activity` and `get_data_availability` in ChatGPT web. For unattended operation, link an hourly Sites schedule to the private service endpoint `POST /admin/auto-sync`. Use Sites service authorization and the `X-MyFitCoach-Maintenance: sync` header. The cleanup-only endpoint is `POST /admin/retention` with the header value `retention`. Obtain service authorization at runtime and keep credentials out of schedule prompts. [Private Site service access](https://learn.chatgpt.com/docs/sites/data-and-connections#call-a-private-site-with-a-siwc-bypass-token)

## Operations and privacy

- **Freshness** — Compare the measurement date, datastore `synced_at`, and Fitbit's device sync time in `get_data_availability`. A failed refresh can leave a previous reading available with its original timestamp. The refresh response lists current per-metric errors under `metric_errors`. If the watch has updated but ChatGPT still shows older totals, wait for the hourly sync or ask MyFitCoach to sync now.
- **OAuth errors** — `GOOGLE_REAUTH_REQUIRED` means the Site needs a valid grant and enabled client secret. For `GOOGLE_HEALTH_ACCESS_DENIED`, check the enabled API and requested scopes. For a local certificate error on macOS, use the `SSL_CERT_FILE` command above.
- **Meal retries** — A Google rejection includes its HTTP status and sanitized diagnostic details when available. An explicit retry of a rejected draft checks Google Health for that meal before sending another write. If a write returns `MEAL_STATUS_UNCERTAIN`, check Google Health before preparing another draft. Repeating a successful confirmation returns the same record ID.
- **Credentials and consent** — Keep Google credentials in encrypted Site secrets or in the ignored local OAuth file. Keep the Site owner-private and turn off ChatGPT model improvement before using live data. Review disclosures and grant only the scopes needed. Save selected summaries to Notion only when approved. [Google Health data policy](https://developers.google.com/health/policies/health-api-developer-user-data-policy) · [ChatGPT data controls](https://help.openai.com/en/articles/7730893-data-controls-in-chatgpt)
- **Revoke access or remove data** — Pause the schedules and remove the app grant in [Google Account Connections](https://myaccount.google.com/connections). Remove the Google secrets, disable the live and nutrition flags, and republish. Use the Sites deletion controls to remove the private Site and its storage. Manage corresponding ChatGPT history and Notion summaries in those products. [Site deletion controls](https://learn.chatgpt.com/docs/sites/managing-a-site#take-down-or-delete-a-site)
- **Hosting budget** — The Site uses one database and the default hostname. At the published rates, 64 MiB of database storage and 10,000 monthly requests would use about 36 of the 125 monthly Plus hosting credits. Sync results include `database_bytes` for monitoring. Scheduled ChatGPT tasks use a separate plan allowance. [Sites hosting rates](https://learn.chatgpt.com/docs/sites/usage-and-cost) · [Scheduled task limits](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)

## Verification

Local tests cover all 23 Fitbit Air types, owner authorization, token and scope errors, pagination, missing and zero measurements, cached readings after a failed refresh, meal serving units, concurrent confirmations, safe retries, and 90-day retention. A live ChatGPT refresh on November 28, 2026 completed without metric errors, all 13 read tools responded, and the confirmed lunch appeared in nutrition history. Native mobile app access and recurring schedule execution were outside that check.
