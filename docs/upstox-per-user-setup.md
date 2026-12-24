# Per-user Upstox setup

Chayas uses one registered Upstox OAuth application, but each Chayas member must authorize their own Upstox account. The OAuth callback binds the resulting access token to the signed-in Chayas UID. Tokens must never be copied between users or looked up by email/phone aliases.

## OAuth configuration

1. Create or use an Upstox Developer App with OAuth authorization-code flow.
2. Set the registered redirect URI to the exact public callback URL shown in Chayas, normally `https://chayas.ai.studio/api/auth/callback`.
3. Store the app credentials in Google Secret Manager as:
   - `chayas-upstox-client-id`
   - `chayas-upstox-client-secret`
4. Bind those secrets to Cloud Run as `UPSTOX_CLIENT_ID` and `UPSTOX_CLIENT_SECRET` (or configure equivalent secure runtime secret references).
5. Each user signs into Chayas, opens Connect Upstox, and completes the Upstox OAuth sign-in in that same browser session. Chayas never asks users to enter their Upstox password, PIN, or TOTP.
6. The notifier webhook cannot securely identify which Chayas UID initiated a broker authorization. It must never bind an access token to pending users; it is informational only. OAuth callback is the supported per-user token-binding path.
6. Users should expect to reconnect when Upstox access tokens expire. Upstox documents the standard access-token expiry at 3:30 AM IST the following day.

## Market-data isolation

Upstox's API usage policy restricts personal API market data to the account holder's own private use and prohibits displaying or redistributing that data to other platform users. Chayas must fetch data with the signed-in user's own token and return it only to that same user's session. Do not use one member's Upstox token or feed as a shared platform feed. Do not represent a public/delayed fallback as authenticated live Upstox data.

## Live algo prerequisites

Paper trading is the default. Live entries remain server-locked unless all of the following are true:

- Upstox and the relevant exchange/broker have confirmed the exact API/algo use case and account eligibility in writing.
- The app/operator has any required empanelment, vendor registration, algo registration, tagging, and user undertakings required for this model. A user clicking a toggle is not regulatory approval.
- Cloud Run has a reserved static outbound IP through a configured VPC connector and Cloud NAT.
- The applicable Upstox API key/client mapping has the correct static IP registered with the broker. A shared Cloud Run egress IP must not be assumed valid for every retail client.
- The registered and actual runtime egress IPs are identical.

Only after the above is complete may the deployment owner deliberately set these Cloud Run environment variables:

- `UPSTOX_LIVE_TRADING_ENABLED=true`
- `UPSTOX_ALGO_COMPLIANCE_APPROVED=true`
- `UPSTOX_REGISTERED_STATIC_IP=<broker-registered IP>`
- `UPSTOX_EGRESS_STATIC_IP=<actual reserved Cloud Run egress IP>`

The two IP values must match exactly. These variables are technical gates only; setting them does not create broker approval or make an otherwise ineligible algo compliant. Keep them unset/false until the broker confirms the configuration. Each user must still explicitly arm live trading for their current Chayas session after connecting their own account. New sessions start in paper mode.

## Cloud Run networking

For static egress, reserve a regional external IP, configure Cloud NAT to use that IP, create a Serverless VPC Access connector (or the supported Direct VPC egress equivalent), and configure Cloud Run egress to route all outbound traffic through it. Set the GitHub Actions repository variable `CLOUD_RUN_VPC_CONNECTOR` to the connector name if using the optional workflow setting. The VPC connector alone does not create a static IP; Cloud NAT and its reserved address are also required.

## Regulatory / provider confirmation

Upstox's published API usage policy currently states that personal market data cannot be shown to other users and that new Business API onboarding is on hold. Confirm with Upstox whether this specific multi-user hosted algo model can be used before enabling live execution. Retail API-algo implementation standards also describe static-IP mapping and broker safeguards. This repository cannot grant that approval.
