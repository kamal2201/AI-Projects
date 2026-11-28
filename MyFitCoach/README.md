# MyFitCoach

MyFitCoach will connect Google Health measurements to ChatGPT for personal fitness coaching. The existing Notion plugin will handle the fitness history independently.

## Phase 0 — Synthetic connection test

This Worker exposes one read-only tool, `get_mock_fitness_snapshot`. It returns a fixed, synthetic record for 15 January 2026 with 7,420 steps and verification code `MYFITCOACH-MOCK-742`. It has no Google access or health records.

Run `npm test` for local checks. To configure a deployment, copy `.openai/hosting.example.json` to `.openai/hosting.json` and set `project_id` to your Site's ID. Run `npm run build` and `npm run validate` to check the deployment artifact.

The live manifest and local credential files are ignored by Git. Use the hosting platform's secret settings for deployment credentials.

Deploy with owner-private access. Install the Site's plugin on the same personal ChatGPT account and open a regular web conversation with both MyFitCoach and Notion selected. Ask ChatGPT to retrieve the mock snapshot, create a child page titled “Mock Fitness Check” under the private Notion test page, read it back, and append “Verified in ChatGPT Web” after approval. Test mobile once web succeeds. Confirm that signed-out visitors and a different account cannot invoke the tool.

The owner-private deployment passed the regular ChatGPT web test. The synthetic step count, verification code, and update were read back from Notion. An anonymous MCP request returned HTTP 401.

## Local Fitbit Air connection check

1. Sign in to Google Cloud with the account you use in Google Health. Create a **Personal mode** project with a **Desktop app** OAuth client and enable the Google Health API in that project.
2. Download the desktop OAuth JSON and save it locally as `client_secret.json`. Keep the JSON in an ignored path and out of chat.
3. From this directory, run `python3 scripts/check_google_health.py client_secret.json --show-steps`. Approve read-only activity access in the browser. The script tests an offline token refresh and prints today's wearable step total on your Mac. Omit `--show-steps` to print only availability. The script keeps tokens in memory for the duration of the check.

The first check uses wearable-only data in Asia/Kolkata. Compare the result against Google Health after the Fitbit syncs. The app's overall total can include other sources.

The local Fitbit Air check successfully refreshed a Google access token and found a wearable step rollup. Live results stay on the Mac.

If the Google Health setup wizard created an External project in Testing, add the Fitbit owner's Google account under **Google Auth Platform → Audience → Test users** before running the check. The seven-day OAuth grant applies to this test setup. Use a Personal mode project for ongoing owner-only access.

If Python on macOS reports a certificate verification error, retry with the operating system's CA bundle.

```sh
SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret.json
```

## Personal-mode OAuth for hosting

1. Open the [Personal-mode onboarding page](https://console.cloud.google.com/auth/overview/personal) with the Google account linked to Fitbit. Create a new Personal-mode project and a **Web application** OAuth client. Select **Use this client for an AI-powered agent** if the option appears.
2. Register `http://127.0.0.1:8765/` as the authorized redirect URI for the one-time local setup. Enable the Google Health API inside the new project. Download the client JSON to `client_secret_personal.json`, which Git ignores.
3. Run the local check with this new client. This confirms the Personal-mode grant can refresh and read steps. The hosted plugin's credentials will be stored in the private Site's runtime secrets.

```sh
SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret_personal.json
```

The Personal-mode Web client passed the local check. Google issued and refreshed access, and the Fitbit Air steps endpoint returned a wearable rollup.

## Hosted fitness tools

The Worker includes a read-only `get_daily_activity` tool for wearable steps, distance, and total calories. It reads saved daily rollups from a private Sites D1 database. It defaults to the last seven days in Asia/Kolkata and accepts inclusive ranges of up to 31 days. Results include the last successful sync per day and distinguish missing readings, recorded zeros, and dates that have never synced.

Keep the Site audience owner-private. After deployment, open `/admin/identity` on the signed-in Site to get its authenticated owner ID. Set it as `MYFITCOACH_OWNER_USER_ID` and set `MYFITCOACH_LIVE_GOOGLE_HEALTH=true` to expose the live read tool. The default deployment exposes the synthetic tool.

Configure `GOOGLE_HEALTH_CLIENT_ID`, `GOOGLE_HEALTH_CLIENT_SECRET`, and `GOOGLE_HEALTH_REFRESH_TOKEN` in private runtime secrets to enable sync. The private Site's manual **Sync Fitbit activity** button backfills up to 31 days of activity and workouts. An hourly Site automation and the owner-only `sync_fitness_data` ChatGPT tool refresh the latest three calendar days. Ordinary ChatGPT reads use the datastore. If a sync fails, the prior successful data remains available.

On a Mac, copy each credential separately with the commands below. Paste each value directly into its matching field in the private Site's secret settings before running the next command. Approve the Google consent screen during the refresh-token step. Clear the clipboard after saving the last secret.

| Site secret | Command run from `MyFitCoach/` |
| --- | --- |
| `GOOGLE_HEALTH_CLIENT_ID` | `python3 scripts/check_google_health.py client_secret_personal.json --copy-hosted-secret client_id` |
| `GOOGLE_HEALTH_CLIENT_SECRET` | `python3 scripts/check_google_health.py client_secret_personal.json --copy-hosted-secret client_secret` |
| `GOOGLE_HEALTH_REFRESH_TOKEN` | `SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret_personal.json --copy-hosted-secret refresh_token` |

The deployed Worker runs on ChatGPT Sites, so a Mac is needed only for the local setup test. Regular ChatGPT web is verified with the synthetic tool. Mobile app availability still needs an account test.

The plugin also exposes the saved workout, sleep, HRV, resting heart rate, heart rate, cardio fitness, body composition, recovery, health summary, and data availability tools. Google Health's exercise summaries can include type, duration, calories, average heart rate, and heart-rate zones. Per-workout maximum heart rate requires a separate telemetry lookup. Saved records show their sync date, and the availability tool reports missing permissions and incomplete coverage.

## Nutrition logging

The nutrition tool shows saved food and hydration logs. Enable meal writes only after obtaining the dedicated Google nutrition write scope and setting `MYFITCOACH_NUTRITION_WRITES=true`. The existing client ID and secret stay in place when refreshing the grant.

```sh
SSL_CERT_FILE=/etc/ssl/cert.pem python3 scripts/check_google_health.py client_secret_personal.json --full-fitbit --nutrition-write --copy-hosted-secret refresh_token
```

Paste the new token into the private Site's `GOOGLE_HEALTH_REFRESH_TOKEN` secret, then publish the settings. Omit `--nutrition-write` for a read-only expanded grant.

Ask ChatGPT to estimate the foods and portions from your photo or description and prepare a meal log. Review the estimate in the private confirmation page. Confirming there writes one meal to Google Health. The photo stays in ChatGPT. The Site receives the meal description, time, and reviewed estimates. Google creates these entries as custom foods. Review the portions and nutrition values before confirming, since Google does not support editing this entry type after creation.

## Site retention

The private Site datastore retains the most recent 90 calendar days in Asia/Kolkata, including today. Cleanup removes older activity rows, metric samples, and meal drafts by meal date. The read tools exclude expired rows even before cleanup runs. Google Health measurements and Notion records follow their own retention rules. The sync button also runs Site cleanup after a successful sync.

## Hosting usage

The owner-private Site uses one D1 database, the default Sites hostname, and no file storage. Photos stay in ChatGPT. Sync and cleanup results report `database_bytes` from D1 metadata, without including any measurements. The hourly job updates existing rows for the latest three calendar days. Older rows expire under the 90-day rule.

At the [published Plus hosting rates](https://learn.chatgpt.com/docs/sites/usage-and-cost), 64 MiB of storage and 10,000 monthly Site requests would use about 36 of the 125 monthly credits, including the database Site's 25-credit base fee. This is a planning example. Check account-wide Sites usage for actual metering. Scheduled ChatGPT tasks also use the plan's separate task allowance.

## Fitbit Air coverage

The integration will account for all 23 Google Health v4 data types listed for Fitbit Air. Availability depends on account grants, the API's supported operations, and actual recorded values.

| Area | Data types |
| --- | --- |
| Activity | `active-minutes`, `active-zone-minutes`, `distance`, `exercise`, `floors`, `sedentary-period`, `steps`, `swim-lengths-data`, `total-calories` |
| Heart and fitness | `daily-heart-rate-variability`, `daily-resting-heart-rate`, `daily-vo2-max`, `heart-rate`, `heart-rate-variability`, `irregular-rhythm-notification`, `run-vo2-max`, `vo2-max` |
| Sleep and breathing | `daily-oxygen-saturation`, `daily-respiratory-rate`, `daily-sleep-temperature-derivations`, `oxygen-saturation`, `respiratory-rate-sleep-summary`, `sleep` |

Report access and measurement availability for each data type. Surface irregular rhythm notifications as recorded events where permitted.

## Live integration gates

- Use the private datastore for reconciled daily rollups. Confirm the usage disclosures, owner consent, and processing controls for selected summaries shared with ChatGPT or Notion under Google's Limited Use requirements.
- Verify Personal-mode OAuth using the Google account linked to the wearable. Check the granted read-only scopes and offline refresh without displaying live records. Confirm quotas and the additional monthly cost.
- Fitbit Air is the target device. Google lists API support for steps, sleep, heart rate, daily HRV, resting heart rate, exercise, and VO₂ max. Actual availability depends on what has synced to the owner's Google Health account. Proceed to live integration after the required account, privacy, access, and cost checks pass.

[Google Health device compatibility](https://developers.google.com/health/data-types/device-compatibility) · [Google Health read-only sync guidance](https://developers.google.com/health/data-management#the_read-only_sync_lifecycle) · [Google Health data policy](https://developers.google.com/health/policies/health-api-developer-user-data-policy) · [Google OAuth audience modes](https://support.google.com/cloud/answer/15549945)
