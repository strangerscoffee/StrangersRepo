# CRM messaging provider bridge

This optional Worker accepts delivery commands through the primary Strangers Coffee Worker's `CRM_MESSAGING` service binding. Its configuration disables workers.dev, preview URLs and public routes. Deploying it with no provider configuration leaves every channel unavailable. Adding a provider never changes the CRM's verified destination, consent, approval and suppression checks.

## Provider configuration

Keep credentials in Worker secrets. Set the provider up separately from the staff Worker and configure only the channels you intend to enable. The capabilities endpoint reports structurally complete configuration. Provider enrolment, sender approval and receiving-client support are checked during setup with the provider.

### Twilio SMS, RCS and WhatsApp

| Setting | Value |
| --- | --- |
| `TWILIO_ACCOUNT_SID` | The Twilio account for these senders |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | A dedicated Twilio API key with permission to create messages |
| `TWILIO_SMS_SERVICE_SID` | Messaging Service with an SMS-only sender pool |
| `TWILIO_RCS_SERVICE_SID` | Messaging Service with the approved RCS sender |
| `TWILIO_WHATSAPP_SERVICE_SID` | Messaging Service with the approved WhatsApp sender |
| `TWILIO_ADVANCED_OPT_OUT_CHANNELS` | Comma-separated channel IDs, set only after enabling and verifying Twilio Advanced Opt-Out on the corresponding Messaging Services |
| `TWILIO_RCS_TEMPLATES`, `TWILIO_WHATSAPP_TEMPLATES` | JSON mapping of the occasions approved for that channel, as described below |

Twilio enforces STOP through its configured services. The local, signed CRM unsubscribe link additionally records the customer preference in Strangers. A STOP-refused provider request becomes a definite rejection. Check STOP handling on each service and use an SMS-only sender pool for SMS. The bridge makes one channel-specific request. RCS uses a recipient with the `rcs:` prefix to disable Twilio's cross-channel fallback. WhatsApp uses the `whatsapp:` prefix. [Twilio Advanced Opt-Out](https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out) · [Send RCS without fallback](https://www.twilio.com/docs/rcs/send-an-rcs-message)

For each enabled RCS or WhatsApp occasion, provision a reviewed Content Template in Twilio and configure its approved `HX…` SID. Map the template's numbered variables in order. `body` is required and contains the selected CRM copy with whitespace normalised for rich template substitutions. `subject` is optional. Marketing templates require exactly one unsubscribe variable. Use `unsubscribeUrl` for a full link in the message body or `unsubscribePath` in an approved link with a static origin. With the default origin, an approved button URL of `https://admin.staffstrangerscoffee.com/{{2}}` receives a path such as `crm/unsubscribe?t=<signed token>` as its second variable. Service templates omit unsubscribe variables. [Twilio Content Templates](https://www.twilio.com/docs/content/using-variables-with-content-api)

```json
{
  "second-order": {
    "sid": "HX_REPLACE_WITH_APPROVED_MARKETING_SID",
    "variables": ["body", "unsubscribePath"]
  },
  "dispatch": {
    "sid": "HX_REPLACE_WITH_APPROVED_SERVICE_SID",
    "variables": ["subject", "body"]
  }
}
```

The example illustrates the mapping format. Use only occasions listed for the channel in the CRM. The bridge disables an occasion when its mapping is missing, its SID format is invalid or the variables do not meet its purpose. The CRM command cannot choose an arbitrary Content SID, sender or endpoint.

### Firebase Cloud Messaging

Set `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` and `FCM_PRIVATE_KEY` for the Firebase project already used by the receiving clients. Use a service account with the Firebase Cloud Messaging API enabled and permission to send messages. The key is its PKCS#8 PEM key. The primary CRM must already have a verified registration token associated with the customer and device. The bridge sends a direct token-addressed notification through FCM v1. [Firebase server authentication](https://firebase.google.com/docs/cloud-messaging/auth-server)

Delivery updates are available with those settings. Marketing push additionally requires `FCM_MARKETING_OPT_OUT_READY=true`, set only once the receiving app exposes an actionable opt-out in the notification journey. It must display the signed `crm_unsubscribe_url` supplied in the notification data and use it to let the recipient unsubscribe. Keep that setting unset until the client has been verified.

`CRM_UNSUBSCRIBE_ORIGIN` defaults to `https://admin.staffstrangerscoffee.com`. Set it only when an isolated installation intentionally uses a different HTTPS Admin origin and signs the same `/crm/unsubscribe?t=…` route.

## Connection and verification

Build the optional Worker with the repository's Wrangler version. Use the same Cloudflare account as the primary Worker. After the provider has been provisioned and verified, the primary Worker's service binding entry is:

```json
{
  "binding": "CRM_MESSAGING",
  "service": "strangers-crm-messaging"
}
```

The primary contacts only `GET https://crm-messaging.internal/v1/capabilities` and `POST https://crm-messaging.internal/v1/deliver`. Capability responses include booleans and the available occasions by channel. They contain no credentials, sender IDs, destinations or provider account data.

The bridge reserves the idempotency key in a SQLite Durable Object before calling a provider. Accepted outcomes return the saved provider ID on replay. An interrupted send or ambiguous acknowledgement leaves the key on hold, including after a Worker restart. Retrying that key can recover a stored outcome. A recovery check never starts another provider send for an unresolved request. Review uncertain outcomes against the provider report before deciding whether to create a new message. A provider authentication refusal can resume after credentials recover. A quota refusal observes the provider’s Retry-After interval, with a minimum of five minutes. Both keep the original message and destination pinned to their reviewed key. Permanent refusals keep their recorded outcome.

The reservation retains a digest, the outcome status and, on provider acceptance, the provider message ID. Message copy, registration tokens, phone numbers and unsubscribe URLs are used only for the live provider request. Provider acceptance records a handoff. It does not confirm that the recipient received the message.

```bash
node --test integrations/crm-messaging/test/*.test.mjs
npx wrangler deploy --dry-run --config integrations/crm-messaging/wrangler.jsonc
```

The tests use mocked Twilio and Google endpoints. They also verify actual local Durable Object storage under concurrency and after a restart.
