# Chayas

Chayas is an India-market analysis and paper-trading workspace with a broker-independent public quote path and an optional authenticated Upstox integration. It supports Firebase sign-in/sign-up with Google or mobile SMS verification, live quotes and ticks, historical candles, option-chain responses, and paper-only position simulation. Public quote ingestion can operate without connecting a broker; authenticated broker streaming and broker-specific account features remain optional.

## Application name and URL

- Display name: **Chayas**
- Application/Cloud Run base name: `chayas`
- GitHub repository: `chayavenki/Chayas`
- Requested AI Studio URL: `https://chayas.ai.studio/`

The free `.ai.studio` subdomain is assigned from the app's Google AI Studio **Publish** panel and is first-come, first-served. Claim `chayas` there and publish the app to activate the requested URL. Until then, use the generated Cloud Run URL. Set `APP_BASE_URL` and `UPSTOX_REDIRECT_URI` to the final public origin.

## Market-data providers

- The public quote path is broker-independent and does not require a broker login. It uses a provider adapter registry in `server/marketDataProviders.js`.
- The default public quote order is Yahoo Finance chart data, followed by Upstox public candles as a fallback. Set `MARKET_DATA_PROVIDER_ORDER` to a comma-separated list of registered adapter names to change the order (default: `yahoo,upstoxPublic`).
- To add another source, implement an adapter that accepts an instrument descriptor and returns a quote containing a positive `lastPrice` (and preferably `source`, `receivedAt`, OHLC, and volume fields), then register it in `fetchSinglePublicQuote` in `server/publicMarketData.js`. A failed adapter is skipped so the next provider can be tried.
- The authenticated Upstox websocket and Upstox historical-candle/option-chain endpoints are still provider-specific optional integrations. Replacing those requires implementing matching streaming, candle, instrument-master, and option-chain adapters; the public quote adapter alone does not replace those broker features.
- Public quotes are third-party market data and may be delayed, rate-limited, or unavailable. The application should surface provider/source timestamps and must not treat missing data as a valid zero price.

## Firebase setup

Use one Firebase project linked to the Google Cloud project that will host the application.

1. Register a Firebase web app and copy its API key, auth domain, project ID, app ID, and (if shown) messaging sender ID into the matching fields in `.env`.
2. In Firebase Authentication, enable **Google** and **Phone** providers. Add `localhost` and the final hosted domain to the authorized domains. Google sign-in also requires completing the provider's OAuth consent configuration.
3. Configure Phone Authentication quotas and billing as required by Firebase. Use Firebase test phone numbers during development; real SMS can incur charges and is quota-limited.
4. Create a Firestore Native database in a region close to Cloud Run. Keep client Firestore rules closed to direct access; the server verifies Firebase ID tokens and only reads/writes under a hash of the authenticated user's ID. Firestore stores per-account model checkpoints and up to 512 recent labeled feature examples per instrument.
5. Local Firestore access uses Application Default Credentials. Sign in with `gcloud auth application-default login`, or configure an approved local service-account credential without committing it.

The Firebase web API key is public configuration, not an authorization secret. Keep `APP_SESSION_SECRET`, Twilio/Resend API credentials, the daily-job secret, Upstox client credentials, and Google service-account credentials private.

## Approved access, OTPs, and PIN

- Google and Firebase-verified phone sign-ins are accepted only for the static administrator identity or a user record with `status: approved` in the server-only `appUsers` Firestore collection. New registrations are stored as pending; only the administrator can approve or deny them from **Home → Access requests**.
- The administrator account is recognized from the verified email or verified Firebase phone claim configured in `server/authPolicy.js`. Use Google sign-in with the configured admin email or verify the configured admin phone through Firebase.
- Registration requires a name and a verified phone. Email is optional; when supplied, a 6-digit email OTP is sent through Resend and must be verified before an administrator can approve the request. Configure `RESEND_API_KEY` and a verified `RESEND_FROM_EMAIL`.
- Registration phone verification uses Firebase Phone Authentication and its reCAPTCHA/quota controls. Requested login tokens and the daily 8 AM IST login code are 4 digits and sent with Twilio; configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`. Login codes are rate-limited, hashed at rest, and expire no later than midnight IST (request codes expire after 10 minutes).
- To send the daily token, create a Cloud Scheduler HTTP job for `POST https://YOUR_SERVICE_URL/api/internal/daily-login-codes`, schedule `0 8 * * *` in the `Asia/Kolkata` timezone, and set the `X-Pulse-Daily-Token-Secret` header to the same value as `DAILY_TOKEN_JOB_SECRET` in Secret Manager. Configure this header through a secrets-aware administrative workflow; do not put the value in shell history or source control. The route sends one code to each approved account with a valid phone number. SMS-provider charges apply.
- Every app sign-in requires a primary factor (Google or a 4-digit SMS/daily token) followed by the user's 6-digit PIN. Accounts without a saved PIN set one during their first approved sign-in; existing PINs persist until changed, and only a scrypt hash is stored. PIN-only login is disabled. Server sessions expire after one hour or midnight IST, whichever comes first.
- Google sign-in for a registered account is associated with its approved record only when Google supplies a verified matching email. Admin approval and every protected API request are enforced by the server, not just by the login screen.

## Run locally

Requirements: Node.js 22+, a Firebase project configured as above, Resend/Twilio credentials for email/requested/daily OTP delivery, and an Upstox developer application for authenticated market data.

1. Copy `.env.example` to `.env`.
2. Set `APP_SESSION_SECRET` to a random value of at least 32 characters. Generate one locally with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
   ```

3. Set `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, and `FIREBASE_APP_ID`. Configure the Upstox app's exact redirect URI as `http://localhost:5173/api/auth/callback`, then set `UPSTOX_CLIENT_ID`, `UPSTOX_CLIENT_SECRET`, and `UPSTOX_REDIRECT_URI`.
4. Install and start:

   ```powershell
   npm install
   npm run dev
   ```

5. Open `http://localhost:5173`, register with a name and verified mobile number, and wait for administrator approval. Configure the admin's Firebase email/phone before approving users. Then sign in with Google, a requested/daily token, or a same-day PIN and use **Connect Upstox**. The Vite server binds to `0.0.0.0`; its startup output includes LAN addresses. To open it from another device, use the PC's LAN IP and port `5173`, allow Node.js through Windows Firewall if prompted, and add that origin to Firebase authorized domains and the Upstox OAuth callback configuration.

The backend listens on port `8787`; Vite proxies `/api` and `/ws` to it. Do not expose port `8787` directly to the internet.

## Deploy to Google Cloud Run

Cloud Run, Cloud Build, Secret Manager, Firestore, and SMS are not guaranteed to be free. Review current GCP/Firebase pricing and configure billing alerts before deployment. Cloud Run is capped at one instance to avoid opening multiple Upstox streams.

1. Install/configure `gcloud`, select a billing-enabled Firebase project, and enable the required APIs:

   ```powershell
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com iamcredentials.googleapis.com --project YOUR_GCP_PROJECT_ID
   ```

2. If the project does not already have a Firestore database, create one in a region near Cloud Run:

   ```powershell
   gcloud firestore databases create --database="(default)" --location=asia-south1 --type=firestore-native --project YOUR_GCP_PROJECT_ID
   ```

3. Configure the Cloud Run service identity with the Firestore data-access role (`roles/datastore.user`). In Firebase Authentication, enable Google and Phone and add the eventual Cloud Run domain to the authorized domains.
4. Create Secret Manager secrets for `APP_SESSION_SECRET`, `DAILY_TOKEN_JOB_SECRET`, `TWILIO_AUTH_TOKEN`, and `RESEND_API_KEY`, and (when Upstox is configured) `UPSTOX_CLIENT_ID` and `UPSTOX_CLIENT_SECRET`. Set non-secret provider identifiers/sender values such as `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, and `RESEND_FROM_EMAIL` as server environment variables. Set `FIREBASE_SERVICE_ACCOUNT_ID` to the Cloud Run service identity email so Firebase Admin can sign custom login tokens with IAM. If signing reports a permission error, grant that identity `roles/iam.serviceAccountTokenCreator` on itself. Grant the Cloud Run service identity access to all referenced secrets. Do not put credentials in the container image or frontend.
5. Deploy from this directory. Replace the Firebase values with the Firebase web app configuration:

   ```powershell
   gcloud run deploy chayas `
     --source . `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --allow-unauthenticated `
     --max-instances 1 `
     --timeout 3600 `
     --port 8080 `
     --service-account YOUR_RUNTIME_SERVICE_ACCOUNT `
     --set-env-vars NODE_ENV=production,FIREBASE_PROJECT_ID=YOUR_GCP_PROJECT_ID,FIREBASE_API_KEY=YOUR_FIREBASE_WEB_API_KEY,FIREBASE_AUTH_DOMAIN=YOUR_FIREBASE_AUTH_DOMAIN,FIREBASE_APP_ID=YOUR_FIREBASE_APP_ID,FIREBASE_SERVICE_ACCOUNT_ID=YOUR_RUNTIME_SERVICE_ACCOUNT,TWILIO_ACCOUNT_SID=YOUR_TWILIO_ACCOUNT_SID,TWILIO_FROM_NUMBER=YOUR_TWILIO_FROM_NUMBER,RESEND_FROM_EMAIL=YOUR_VERIFIED_SENDER `
     --set-secrets APP_SESSION_SECRET=pulseoptimus-prime-session-secret:latest,DAILY_TOKEN_JOB_SECRET=pulseoptimus-daily-token-job-secret:latest,TWILIO_AUTH_TOKEN=twilio-auth-token:latest,RESEND_API_KEY=resend-api-key:latest
   ```

   `FIREBASE_MESSAGING_SENDER_ID` is optional. Add the Upstox secrets with `--set-secrets` when configured. Public Cloud Run ingress is required for browser access and OAuth; the app still requires a Firebase-authenticated user.
6. Get the Cloud Run service origin:

   ```powershell
   gcloud run services describe chayas --project YOUR_GCP_PROJECT_ID --region asia-south1 --format="value(status.url)"
   ```

   Update `APP_BASE_URL` to that origin and set `UPSTOX_REDIRECT_URI` to `<origin>/api/auth/callback` after registering the exact URI in the Upstox developer console. Add the final origin to Firebase's authorized domains, then update the service:

   ```powershell
   gcloud run services update chayas `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --update-env-vars APP_BASE_URL=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN,UPSTOX_REDIRECT_URI=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN/api/auth/callback
   ```

   After claiming the `.ai.studio` subdomain in AI Studio, use that final origin instead.
7. Configure the Cloud Scheduler job described above and open the service URL to verify registration, email/SMS delivery, admin approval, Google sign-in, requested/daily token sign-in, same-day PIN, Firestore checkpoint loading, and Upstox OAuth separately. A configured Firebase project, OTP delivery providers, and Cloud Run identity are required; market data additionally requires valid Upstox credentials and permissions.

Cloud Run WebSockets reconnect when the 60-minute request limit is reached. Each approved app user can authorize their own Upstox account. The server keeps market-data streams and subscriptions isolated per app user; users still need their own valid Upstox authorization, and Upstox/API quotas and Cloud Run instance limits apply.

## Secure Upstox automatic connection

The app can request an Upstox access token automatically after the configured Chayas owner signs in. The owner still approves the request in Upstox; the app does not bypass the broker's approval or PIN. Other Chayas users must connect their own Upstox account through OAuth.

Automatic linking is deliberately restricted to one exact owner mapping because Upstox's notifier identifies the broker account, not a Firebase session. Configure both values on the server:

- `UPSTOX_OWNER_UID`: the Firebase UID of the one Chayas administrator account allowed to receive the automatic token.
- `UPSTOX_USER_ID`: the exact Upstox `user_id` / UCC expected in the notifier payload and verified profile.

Do not paste either value into source control or the browser. Configure them as Cloud Run environment variables (or local server environment variables). Example:

```sh
gcloud run services update chayas-neural \
  --region asia-south1 \
  --project YOUR_GCP_PROJECT_ID \
  --update-env-vars UPSTOX_OWNER_UID=YOUR_FIREBASE_ADMIN_UID,UPSTOX_USER_ID=YOUR_UPSTOX_USER_ID
```

The notifier token is accepted only when its `client_id` matches the configured Upstox app and the verified Upstox profile `user_id` matches `UPSTOX_USER_ID`. It is encrypted with a key derived from `APP_SESSION_SECRET` before being stored in the server-only Firestore collection `upstoxAutoTokens`, under the configured Firebase UID. No plaintext broker token is stored in Firestore. Cloud Run's runtime service account therefore needs Firestore access. Expired or rejected tokens are discarded. If either owner binding is missing or mismatched, automatic linking stays disabled and normal Upstox OAuth remains available.

The notifier endpoint is an unauthenticated broker callback by design; if `UPSTOX_NOTIFIER_TOKEN` is configured, the matching token must be included in the registered notifier URL. Never log or expose notifier access-token payloads.

## Gemini market assistant

The Equity dashboard includes an optional Google Gemini assistant that explains the currently selected instrument's observed Upstox quote, recent candles, support/resistance measurements, and analysis-agent/model context. It is an explanatory tool only: it does not place broker orders or provide guaranteed predictions.

1. Create an API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
2. Add `GEMINI_API_KEY` to the server's `.env` file for local development, or store it in Google Secret Manager for Cloud Run.
3. Optionally set `GEMINI_MODEL` (defaults to `gemini-2.5-flash`).
4. Restart/redeploy the server. The browser calls the authenticated `/api/ai/gemini` endpoint; the key is never sent to the frontend.

Do not commit your real API key or paste it into source files, browser configuration, or chat. Gemini usage is subject to Google's model availability, quotas, and billing terms.

## Live analysis agents and model storage

- Independent trend, price-structure, volume, open-interest, neural/logistic-model, and data-quality agents consume the same observed market context on each incoming tick. A coordinator publishes partial findings as agents finish and reports disagreement rather than creating a guaranteed signal.
- The online neural network (4 inputs → 8 hidden units → 1 output) and logistic baseline learn only from live Upstox ticks, using short-window returns and realized tick volatility to estimate five-second direction. They require 100 matured labels before displaying probabilities.
- A Firestore checkpoint is saved per Firebase user and instrument after 25 additional labels and on sign-out. It includes model parameters, rolling scores, and at most 512 recent labeled feature examples. Persistent writes require Firestore and Cloud Run/local credentials.
- This is online fitting, not an out-of-sample backtest. The models exclude fees and slippage and do not submit orders or override paper-trading risk gates.
- Market structure, OI, Greeks, volume, and option-chain details appear only when the corresponding Upstox endpoints supply those values. Unsupported social/news sentiment and index constituent weights are not fabricated.
- Paper positions and risk inputs remain browser-local. There is no live order API in this build. No accuracy, return, or target hit rate is guaranteed.

## Authentication providers

- Sign-in supports Google OAuth and Firebase Phone Authentication with SMS verification and invisible reCAPTCHA.
- New users can submit an access request using either Google or a verified mobile number. The existing server-side approval policy remains authoritative; phone verification does not bypass Admin approval.
- To enable mobile login, enable **Phone** under Firebase Authentication → Sign-in method, configure the SMS region policy and quotas, and add each production hostname to Firebase Authentication's authorized domains. Add test phone numbers in Firebase for development.
- Firebase Phone Authentication can incur SMS charges and is subject to regional availability, quotas, and abuse protection. The browser must be able to load Firebase's reCAPTCHA challenge.

## GitHub Actions deployment to Cloud Run

The repository includes an optional deployment workflow at `.github/workflows/deploy-cloud-run.yml`. It deploys the Dockerfile to Cloud Run after a push to `main`, or on manual workflow dispatch, when the required GitHub secrets are present.

Configure these repository Actions secrets:

- `GCP_WIF_PROVIDER`: full Workload Identity Provider resource name.
- `GCP_SERVICE_ACCOUNT`: deployer service-account email authorized by that provider.
- `APP_SESSION_SECRET`: random secret with at least 32 characters. The workflow stores/rotates it in Secret Manager as `chayas-app-session-secret`.

Optional repository Actions variables:

- `GCP_PROJECT_ID` (defaults to `chayas-518219`).
- `GCP_REGION` (defaults to `asia-south1`).
- `CLOUD_RUN_SERVICE` (defaults to `chayas-neural`).
- `GCP_RUNTIME_SERVICE_ACCOUNT`: service account for the running Cloud Run service. Grant it Firestore access (for example, `roles/datastore.user`) and Secret Manager access to the session secret.

The deployer identity needs permission to build and deploy Cloud Run source, create/update Secret Manager secrets, and act as the runtime service account. Enable Cloud Run, Cloud Build, Artifact Registry, Secret Manager, and Firestore APIs first. Configure Workload Identity Federation for the GitHub repository; avoid long-lived service-account JSON keys.

The workflow skips deployment safely when the required GitHub secrets are absent. After the first successful deploy, add the Cloud Run service hostname to Firebase Authentication's authorized domains. If Upstox OAuth is enabled, register `<Cloud Run URL>/api/auth/callback` as the exact redirect URI. The workflow deploys a Cloud Run service URL; mapping `chayas.ai.studio` to it requires a separate domain-mapping/DNS change and is not performed automatically.
