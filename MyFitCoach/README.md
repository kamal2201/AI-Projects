# MyFitCoach

MyFitCoach will connect Google Health measurements to ChatGPT for personal fitness coaching. The existing Notion plugin will handle the fitness history independently.

## Phase 0 — Synthetic connection test

This Worker exposes one read-only tool, `get_mock_fitness_snapshot`. It returns a fixed, synthetic record for 15 January 2026 with 7,420 steps and verification code `MYFITCOACH-MOCK-742`. It has no Google access or health records.

Run `npm test` for local checks. To configure a deployment, copy `.openai/hosting.example.json` to `.openai/hosting.json` and set `project_id` to your Site's ID. Run `npm run build` and `npm run validate` to check the deployment artifact.

The live manifest and local credential files are ignored by Git. Use the hosting platform's secret settings for deployment credentials.

Deploy with owner-private access. Install the Site's plugin on the same personal ChatGPT account and open a regular web conversation with both MyFitCoach and Notion selected. Ask ChatGPT to retrieve the mock snapshot, create a child page titled “Mock Fitness Check” under the private Notion test page, read it back, and append “Verified in ChatGPT Web” after approval. Test mobile once web succeeds. Confirm that signed-out visitors and a different account cannot invoke the tool.

## Live integration gates

- Verify that the Google Health read-only sync guidance permits on-demand reconciled reads without a datastore. Confirm that the planned transfers to ChatGPT and approved summaries to Notion satisfy Google's Limited Use requirements, including any applicable security assessment.
- Verify Personal-mode OAuth using the Google account linked to the wearable. Check the granted read-only scopes and offline refresh without displaying live records. Confirm quotas and the additional monthly cost.
- Record the regular ChatGPT web and Notion test results. Proceed to live integration after the required account, privacy, access, and cost checks pass.

[Google Health read-only sync guidance](https://developers.google.com/health/data-management#the_read-only_sync_lifecycle) · [Google Health data policy](https://developers.google.com/health/policies/health-api-developer-user-data-policy) · [Google OAuth audience modes](https://support.google.com/cloud/answer/15549945)
