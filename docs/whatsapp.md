# WhatsApp order updates

Customers who tick "Receive order updates on WhatsApp" get each order update on WhatsApp.

## Meta WhatsApp Cloud API (direct)

| Variable | Value |
| --- | --- |
| `WHATSAPP_CLOUD_TOKEN` | Access token from Meta for Developers → your app → WhatsApp → API Setup (temporary 24-hour token for testing; a System User token for production) |
| `WHATSAPP_PHONE_NUMBER_ID` | "Phone number ID" on the same page |
| `WHATSAPP_TEMPLATE` | Optional. Name of an approved message template |
| `WHATSAPP_TEMPLATE_PARAMS` | `true` if that template has two body variables: `{{1}}` = title, `{{2}}` = message |
| `WHATSAPP_TEMPLATE_LANG` | Optional, default `en_US` |

Without a template, messages go as plain text. WhatsApp delivers plain text only within 24 hours of the customer's last message to the business, so production needs an approved template such as:

> *{{1}}*
> {{2}}
> – RocksCart

On Meta's free test number, messages reach only the (up to 5) recipient numbers added on the API Setup page.

## Relay webhook (any provider)

Alternatively set `WHATSAPP_WEBHOOK_URL` (and optionally `WHATSAPP_WEBHOOK_TOKEN`): each message is POSTed as `{ channel, to, template, title, body, data }`. The Cloud API settings win when both are set.

## Alerts to the Super Admin

"Item not available" and "no rider yet" go to the number under Admin → Fees and charges → Alerts (setting `admin_alerts`). Until a provider above is connected, the packer's button opens WhatsApp with the message already written; without a number, alerts show only on the admin website.
