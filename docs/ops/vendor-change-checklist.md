> **Draft — owner ratification required.** This is a working checklist, not a
> commitment to anyone, and it takes no legal position. Which vendor terms are
> acceptable is the owner's decision. (#3065)

# Vendor change checklist (draft)

Use it whenever who receives a user's data changes, or what they may do with it:

- a new party: a vendor, a model provider, a host, an error or mail service;
- a new model, endpoint, account or region at a party already in use;
- a new kind of data sent to a party already in use;
- a vendor changes its terms, its training or retention setting, or its own
  sub-processors, or an agreement runs out;
- a party is dropped.

It is for the people who run or change Adepthood. The record it keeps up to date
is the recipient register, `backend/src/privacy/recipients.py`.

## 1. Stop first, if it is already happening

If a party **already in use** changed its terms, or data already went to one
nobody reviewed, treat it as an incident, not as paperwork. Follow
[privacy-incident-response.md](privacy-incident-response.md): flip the switch for
that path, then come back here.

## 2. Say what the code can establish

- [ ] The party has one row in `RECIPIENTS`: its name and role, the hosts and
      variables that address it, every place the code dials it, the kinds of data
      each flow carries, what sets the flow off, and whose account it runs under.
      `backend/tests/security/test_recipient_register.py` finds a dial with no row,
      and a row whose dial is gone.
- [ ] A new model is in the row's `approved_models`. An unlisted one blocks claims
      C04, C05 and C06.
- [ ] The party has a sink in `backend/src/privacy/sinks.py`, with the journal
      tiers that may reach it. An Intimate entry may reach none outside the primary
      journal boundary that module defines.
- [ ] A party that must receive no content has a leg in
      `backend/tests/security/test_content_canary_sinks.py`.

## 3. Ask the owner for what only he can establish

Each of these stays `UNVERIFIED` until the owner gives the value and where its
proof is kept (#3269). Nobody else fills one in, and nobody does it from memory.

- [ ] `purpose`: what the party uses the data for.
- [ ] `retention`: how long it keeps it, exceptions included.
- [ ] `training_setting`: whether it may train on it, and the account setting that
      says so. Not training is not the same as not keeping.
- [ ] `agreement_ref`: the agreement that says these things.
- [ ] `agreement_expires`: when that agreement ends, if it does.
- [ ] `responsible_owner`: who looks after the relationship.
- [ ] `evidence_ref`: the receipt behind all of the above.
- [ ] `reviewed_at`: the day it was checked.

## 4. Say it to the people whose data it is

- [ ] `docs/legal/privacy-policy.md`, "Who else receives your data", names the
      party in a paragraph of its own and says what it receives and when.
      `backend/tests/security/test_recipient_policy_reconciliation.py` holds the
      policy and the register to each other.
- [ ] `docs/your-data.md` lists it where it names every party.
- [ ] If people agreed to something narrower than what now happens, stop. Asking
      them again is a product decision for the owner, taken before the change
      ships.

## 5. Check the claims and the way back

- [ ] No claim is published on the strength of this change. C04 (no training), C05
      (no selling) and C06 (stated purpose only) stay withheld while `claim_ready`
      in the register reports any block.
- [ ] [privacy-incident-response.md](privacy-incident-response.md) says which
      control stops the flow, and how the party's credential is revoked.
- [ ] The new credential is held as
      [platform-access.md](platform-access.md#4-standing-rules) says: in escrow,
      then sealed.

## 6. Dropping a party

- [ ] The code no longer dials it, and its row, sink and policy paragraph are gone.
- [ ] Its credential is revoked at the vendor and unset here.
- [ ] The owner records what the party may still hold, and until when. Removing the
      code deletes nothing on the vendor's side.
