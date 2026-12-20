# Chayas Firestore Security Specification

## Data Invariants
1. Default deny catch-all (`match /{document=**}`) blocks all unlisted collections and operations.
2. All writes to `/users`, `/appUsers`, `/admins`, and `/adminConfig` require a verified Google account (`request.auth.token.email_verified == true`).
3. Every user registering at `/appUsers/{userId}` can ONLY create their own document (`uid == request.auth.uid`, `email == request.auth.token.email`) with `role == 'user'` and `status == 'pending'`. Regular users cannot update or delete `/appUsers/{userId}`, preventing self-approval or role escalation.
4. Only verified administrators (`venki.chaya@gmail.com` or an existing `/admins/{request.auth.uid}` record) can list `/appUsers` or update approval status (`approved`, `denied`, `pending`).
5. Only verified administrators can read or write `/adminConfig/access` (storing the hashed 6-digit static Admin login code). Regular users receive `PERMISSION_DENIED` on any read or write.
6. All timestamp fields (`createdAt`, `updatedAt`, `decidedAt`) must equal `request.time`. All strings and arrays have explicit size bounds, and all document IDs match `^[a-zA-Z0-9_\-]+$`.

## Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Self-Approval on Create**: Regular user creates `/appUsers/{uid}` with `status: "approved"`.
2. **Self-Admin Role Escalation on Create**: Regular user creates `/appUsers/{uid}` with `role: "admin"`.
3. **Self-Approval on Update**: Regular user updates own `/appUsers/{uid}` to set `status: "approved"`.
4. **Shadow Field Injection**: Regular user creates `/appUsers/{uid}` with an extra ghost field `isVerified: true`.
5. **Email Spoofing**: Unauthenticated or unverified token (`email_verified: false`) claims `email: "venki.chaya@gmail.com"`.
6. **Cross-User PII Read**: Regular user A attempts `get` on `/appUsers/{userB}`.
7. **Collection Scraping**: Regular user attempts `list` on `/appUsers`.
8. **Admin Config Theft**: Regular user attempts `get` on `/adminConfig/access`.
9. **Admin Registry Injection**: Regular user attempts `create` on `/admins/{uid}`.
10. **Immutable Field Tampering**: Admin attempts to modify `uid`, `email`, or `createdAt` during an approval update on `/appUsers/{userB}`.
11. **Timestamp Forgery**: User submits a client-supplied past/future `createdAt` instead of `request.time`.
12. **Resource / ID Poisoning**: Caller passes a 1.5KB string as `{userId}` or `{displayName}`.
