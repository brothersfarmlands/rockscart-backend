# Firebase: mobile-number login, Google login and push

Set `FIREBASE_PROJECT_ID` (sign-in) and `FIREBASE_SERVICE_ACCOUNT_JSON` (push). No Firebase Admin SDK is needed.

## Sign-in (app uses Firebase Auth)

- Mobile number: the app verifies the number with Firebase phone auth (SMS), then sends the Firebase ID token:
  `POST /v1/auth/firebase { idToken, whatsappOptIn? }` → same response as `/v1/auth/otp/verify` (access + refresh tokens, profile).
  The account is the same one the old SMS-code login uses for that number.
- Google: the app signs in with Google through Firebase and sends the ID token to the same endpoint. The account is keyed by the verified Google email.
  Delivery needs a mobile number, so the app then verifies one with Firebase phone auth and sends `PUT /v1/me/phone { idToken }`.
  A number already used by another account is refused (`409 phone_in_use`).
- Staff accounts can never sign in this way.
- The built-in `/v1/auth/otp/*` login still works (with `SMS_WEBHOOK_URL`, or `OTP_EXPOSE_DEV_CODE` on staging).

## Push

With the service account set, order updates go straight to FCM HTTP v1 for every registered device (`PUT /v1/me/devices`).
Devices FCM reports as gone are switched off. Without it, the `PUSH_WEBHOOK_URL` relay is used as before.
