# phase-6-00: Gumroad business setup

**Labels:** `phase-6`, `operations`, `human-action`
**Epic:** [`phase-6-epic`](phase-6-epic.md) (#1938)
**Tracked in:** #1940

A runbook for a person, not an agent. Gumroad has no API for creating a product,
and publishing one, buying one and holding its secrets are the owner's steps.
Put no secret, access token or real product id in this file or in an issue.

## Already done (recorded on #1940)

Don't repeat these.

- The APTITUDE membership is live: one tier, monthly and yearly, $0 minimum, with
  licence keys on.
- The API access token, the webhook secret and the membership's product id are set
  on the backend.
- The owner has bought at $0, received a key and made an account with it.

The webhook is registered by API, one subscription per event:
[Gumroad Webhook Registration](../../DEPLOYMENT.md#gumroad-webhook-registration).
Token packs need the `sale`, `refund` and `dispute` ones. Gumroad's dashboard no
longer has a Ping setting for this.

## The three token packs

They exist in Gumroad as **unpublished drafts** (2026-09-06). The names, prices,
sizes and text below are the owner's, from #1940.

| Product name | Price | Offerings |
| --- | --- | --- |
| A Small Offering — 50 Adepthood offerings | $5 | 50 |
| A Generous Offering — 125 Adepthood offerings | $10 | 125 |
| A Sustaining Offering — 300 Adepthood offerings | $20 | 300 |

Each is a one-time digital product at a fixed price. **Licence keys are off**: the
webhook finds the buyer by email address and the pack by product id, so there is
nothing to redeem.

### Text

Short description:

> {N} offerings for Resonance passes or longer reflections. They never expire.

Product page:

> A {small | generous | sustaining} offering for more room to reflect.
>
> Includes {N} Adepthood offerings. One offering opens one Resonance pass or
> expands one margin note into a longer letter. Offerings never expire.
>
> Purchase with the same email address you use for Adepthood. Your balance is
> added automatically. If you buy before creating your account, it will be waiting
> when you sign up.
>
> Nothing to download.

Receipt:

> Thank you. Your offerings have been sent to Adepthood.
>
> Sign in with the same email address used for this purchase. Your balance should
> appear automatically. If you have not created your account yet, the offerings
> will arrive when you sign up.
>
> Nothing needs to be downloaded.

### Before you publish: is the text still true?

It was written in September. Since October an offering pays only for a reflection
or letter that **the buyer's own vault** answers (#3067, #3096). Without a vault,
the app asks for the person's own AI key, and offerings buy nothing. So someone
with no vault could pay for a pack they cannot use. Whether the page says so, or
the packs wait, is the owner's decision. The text above is unchanged until then.

## Steps

1. **Check each draft** against the table and the text: name, fixed price, licence
   keys off.
2. **Copy the three product ids** from Gumroad. Copy them whole: an id can end in
   `=` signs, and those are part of it.
3. **Set two variables on the backend service**, in the platform's variables panel,
   before anything is on sale. The ids here are made up:

   ```text
   GUMROAD_TOKEN_PACK_PRODUCT_IDS=small-id==,generous-id==,sustaining-id==
   GUMROAD_TOKEN_PACK_SIZES=small-id==:50,generous-id==:125,sustaining-id==:300
   ```

   The first says which products are packs. The second says what each is worth. A
   pack in the first and not in the second credits nothing.
4. **Deploy**, so the running service has them.
5. **Publish** the three products.
6. **Link to them from the app, if wanted.** `EXPO_PUBLIC_CREDIT_PACK_URL` on the
   frontend is the page the empty-balance notice opens. Unset, the app doesn't
   mention buying. The app calls these "BotMason credits".
7. **Check that it works** (next section).

## Check that it works

Buying is the owner's step, because it can cost real money. Use an account made for
the purpose. Read the balance as an admin, in `offering_balance` from
`GET /admin/users/{user_id}/summary`, and the log on the backend service.

| Do this, for each pack | Expect |
| --- | --- |
| Buy it with the test account's email address | The balance rises by the pack's size. The log says `gumroad_token_pack_credited` |
| Send the same sale to the webhook a second time | The balance doesn't move |
| Refund it | The balance falls by the pack's size, below zero if some was spent. The log says `gumroad_token_pack_clawed_back` |
| Send the same refund a second time | The balance doesn't move |

To send one again, use the sale's own values. A sale that was credited shows its id
in the same admin summary (`gumroad_sales`, `gumroad_sale_id`). For one that was
not, take the id from Gumroad:

```bash
read -rs GUMROAD_WEBHOOK_SECRET   # from the password manager; keeps it out of history
curl --fail-with-body -sS "$BACKEND/webhooks/gumroad/ping?secret=$GUMROAD_WEBHOOK_SECRET" \
  --data-urlencode "resource_name=sale" \
  --data-urlencode "sale_id=$SALE_ID" \
  --data-urlencode "product_id=$PRODUCT_ID" \
  --data-urlencode "email=$BUYER_EMAIL"
```

For a refund, put `refund` in place of `sale`.

Then, once: buy a pack with an address that has no account, and sign up with that
address. The new account starts with the pack's offerings.

If nothing was credited, the log says why:

- `unknown_product`: the id is in neither product list. Compare it with Gumroad's,
  `=` signs included.
- `token_pack_size_unconfigured`: the id has no size, or the size isn't a whole
  number above zero.
- `gumroad_webhook_rejected`: the webhook's secret doesn't match the backend's.

Fix the variable, deploy, and send the sale again. It is credited then, once. To
put right a single balance by hand, use `POST /admin/users/{user_id}/tokens`.

## Once a pack has been sold

- **Never remove its id from either variable, and never change its size.** A refund
  takes back the size that is configured on the day of the refund. Remove it and a
  refund takes back nothing. Change it and a refund takes back the wrong amount.
- To stop selling a pack, unpublish it in Gumroad and leave the variables alone.
- To sell a different size, make a new product and add its id to both variables.

## Done when

- [x] The membership is live, with licence keys and a $0 price.
- [x] The access token, webhook secret and membership product id are set.
- [ ] The three packs are published.
- [ ] Both pack variables are set and deployed.
- [ ] Purchase, repeat, refund and buy-before-signup were each seen to work.
