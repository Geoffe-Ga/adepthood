# Your data

Adepthood is journal-first, and the writing is yours. This page says exactly
what that means in practice: how to take a copy of everything you have written,
how to delete your account, what deletion reaches, and what deliberately
survives it.

It is written for the person using the app, not only for the person building
it. Nothing here is a promise the code does not keep — every claim below is
pinned by a test (`backend/tests/test_account_deletion_policy.py`,
`backend/tests/test_data_export_manifest.py`), and the authoritative statement
of each half lives in `backend/src/domain/account_deletion.py` and
`backend/src/domain/data_export.py`.

## Taking a copy of your writing

**Settings → Export my data.** Nothing to request, nothing to wait for, no
email with a link in it: the app asks the server for your archive, saves it to
this device, and hands it to the share sheet so you can put it wherever you
keep things.

You get two files, and a third if you use a Creek Vault.

- **`adepthood-export-<date>.json`** — everything, in a format that can be read
  back in. Your entries, their titles, tags and privacy tiers; your habits,
  goals, groups and every check-in; your practices, sessions, recipes and tags;
  your course progress, prompt answers and reflections; your margin notes and
  promoted passages; your energy plans and return arcs; the depths you chose;
  every beta feedback report you filed, in full; and the ontologized corpus —
  your own sentences, classified into the ten frequencies.
- **`adepthood-journal-<date>.md`** — the journal alone, as Markdown, oldest
  first. This is the one to open if you want to *read* it.
- **`adepthood-vault-<date>.json`** — what your Creek Vault holds of yours.
  See [If you use a Creek Vault](#if-you-use-a-creek-vault) below.

Entries you deleted are in neither of the first two files.

If this deployment connects an independent Habit Goblin, the JSON file also
contains its owner-scoped authoritative snapshot under `authoritative_habits`:
habits, cadence and lifecycle history, events, reviews, and reminders. Its
`complete` field is `true` only when that service answered. If it is asleep or
unreachable, the rest of the archive still downloads, but this section says
`"complete": false` and names `service_unavailable`; try again for a whole copy.

Your entries are stored encrypted, and the export decrypts them. What you get
is what you wrote, not what the database holds. Anyone who gets hold of the
file can read it, which is the point and also the caution: it is a plaintext
copy of your journal, so put it somewhere you would be willing to keep a
paper one.

### What the export leaves out, and why

Three kinds of thing, and the archive itself lists them under `not_included`
with the reason for each, so the file can be trusted about what it does contain.

1. **Secrets.** Your password hash, your sign-in links to Google or Apple, any
   outstanding password-reset token, the key to a Creek Vault you
   connected, and the encrypted copy of your own AI provider key that a
   managed vault sorts your writing with. A working credential in a file on a laptop is a credential
   somebody else can use.
2. **Records the system kept about your usage rather than things you wrote.**
   Sign-in attempts and the addresses they came from, AI metering, wallet
   accounting, which tips the interface has shown you.
3. **Things that are not yours to take.** The shared 36-week curriculum, and
   purchase records held by the seller. Practices you *contributed* to the
   shared catalogue are yours and are in the export — you wrote them.

### If you use a Creek Vault

The first two files cover your Adepthood data. The third,
**`adepthood-vault-<date>.json`**, is what your vault holds of yours: every
document and attachment you imported, as its original bytes (base64, with a
SHA-256 so you can check each one), and every fragment the vault made of your
writing, verbatim, with its privacy tier, frequency and phase. Intimate
fragments are included — it is your writing, coming back to you. For a managed
vault this matters most: it holds the only copy of a document you imported, and
you cannot reach it except through Adepthood, so this file is how you take
those documents with you. (A document's original filename is not in it, only
its file type. The names you sent are in the first file, under
`upload_receipts`.)

It is a separate file so the first two still download when your vault is
asleep or unreachable. When the vault cannot answer, the app says so — "your
vault is asleep or unreachable", or "your vault needs an update before its
content can be exported" — rather than saving an empty file. If the vault stops
answering partway through, the file ends with `"complete": false` and an
`incomplete_reason`, keeping everything read so far; a file is only marked
`"complete": true` when every page was read and every item included. Try again
for a whole copy. Nothing of what the file contains is logged — only that an
export ran, and how many items it carried.

An ordinary managed
Fly vault is provider-managed and operator-readable: Fly and privileged
Adepthood or Creek operators can access its stored bytes ([Operator access to
a managed vault](#operator-access-to-a-managed-vault) says more).
If the vault's own deployment allows it a cloud model (its
`CREEK_CLOUD_CONSENT` setting), what it holds of yours also goes to that
model's provider, under the vault's configuration rather than Adepthood's. The
[privacy policy](legal/privacy-policy.md) names every party that receives
anything of yours: Railway, which hosts Adepthood's server and database and
holds its backups; the language-model provider; your vault, Fly for a managed one, and the vault's
model provider; Gumroad; Sentry; the email relay (Resend, or the deployment's
own mail server); and Google or Apple if you sign in with one.
If the deployment connects a Habit Goblin, that independently deployed service
also receives the habit records and structured Habit interactions you submit.
If you linked a Workshop account and turned on **Habit Goblin** under it in
Settings, the Workshop's Habit Goblin can read your habits and what you logged,
and record completions, and the AI chat app you use it from sees them. Turning
the switch off or unlinking stops both.

A reflection needs AI. Without a vault, it needs your own AI key; with neither,
the app asks for a key and writes nothing in its place. Each reflection reads a
few passages of your own writing: from your writing sorted by Aspect, once you
have said yes under **Settings → What reflections draw on** and something has
been sorted, and otherwise from your most recent entries. Your entries are
sorted only in your vault, the storage where your Corpus is kept; Adepthood's own
server sends no entry to a language model to be sorted. So without a vault,
saying yes sends nothing anywhere and sorts nothing, and your answer is kept
for when you have one. With a vault, saying yes means each entry you finish
is sorted there, and lets **Sort the rest of your writing** send it the entries
it does not have yet; with the switch off, your vault keeps your entries and is
asked to sort none of them. An Intimate entry is
never sorted and never sent. Two things
do change while a vault is connected: a vault that can answer reflections
itself may answer them from its own copy, and documents you bring in have
somewhere to go. A document goes to your vault or nowhere: without a vault
ready for your account it is not read, sorted or kept anywhere.

### That an export happened is recorded

The server notes the date, your account id, and how many records went — for a
vault export, how many documents and fragments and whether it was complete — and
nothing else. Not a line of what the archive said. The same rule as the
deletion receipt, for the same reason.

## Operator access to a managed vault

The people who run managed storage can technically read what is stored in it.
For a managed vault on Fly, they are Fly, and anyone with enough access at
Adepthood or at Creek (the software behind it). It is not hidden from them.
A managed vault keeps your writing readable so that it can sort what you send
it on its own, while you are away; that is why this is so.

Work to make that access rare, deliberate and visible to you is under way.
Each safeguard against that access is named here only once it has shipped
and been independently checked; none has been yet. Until then, read this
section as the whole of what is promised.

Whatever is added here, it will not make reading your vault impossible. If
you need storage that nobody else runs, you can run your own vault and
connect it instead ([Running your own vault](#running-your-own-vault)
below).

## Running your own vault

Nobody needs this. Adepthood is complete without a vault, and a managed one is
offered separately. This is for people who already run their own.

**Settings → Where your writing lives → Advanced: connect a vault you run
yourself.** It asks for two things: the public web address your vault answers
on, starting `https://`, and the key your vault issued. Adepthood then sends it
a copy of each entry when you save or edit it, and of each voice draft if your
vault accepts them, and documents you bring in go to it and are kept only there,
not in Adepthood. Nothing Intimate is sent. You can disconnect whenever you
like.

A vault is a service running on a computer the open internet can reach. It is
not a folder on your phone or laptop, and it is not a cloud drive. Adepthood's
server is the one that connects to it, so an address only your own network can
reach is refused: a private or local network address, a loopback address such
as `localhost`, or a name that resolves to one of those. So is an address
without `https://`, because the key travels with every request.

## Bringing in writing from elsewhere

You may have years of writing in other places. **Bring in your writing** takes
as much or as little of it as you like, and only what you choose. Apart from
one forthcoming connection, everything comes in as a file you hand over.
Adepthood does not sign in to your other accounts or read them for you.

| Where the writing is now | How it comes in |
| --- | --- |
| Files on your device | Choose the files. |
| A folder of notes | Choose the folder, such as an Obsidian vault, in a web browser that can hand one over. Bringing the same folder in again updates its notes. |
| ChatGPT | Ask ChatGPT for an export of your data. Send the `.zip` it gives you, or the `.json` conversations file from inside it. |
| Claude | Ask Claude for an export of your data. Send the `.zip` it gives you, or the `.json` conversations file from inside it. |
| Discord | Ask Discord for a copy of your data, which is an export archive. Send the `.zip` it gives you, or a `.json` messages file from inside it. |
| Substack | Export your posts from Substack and send the `.zip` it gives you. |
| Google Drive | Forthcoming. For now, download the files you want and choose them here. |

ChatGPT, Claude and Discord have no button here because there is nothing to
connect: the export archive is the only way their history comes in, and you
have to ask them for it first.

The file types that can come in are `.md`, `.markdown`, `.txt`, `.text`,
`.log`, `.pdf`, `.docx`, `.rtf`, `.html`, `.htm`, `.csv`, `.xlsx`, `.pptx`,
`.png`, `.jpg`, `.jpeg`, `.gif`, `.bmp`, `.tiff`, `.webp`, `.zip` and `.json`.
A `.json` that is not a conversation export is turned away.

### What happens to a file you bring in

- **It keeps the level you gave it.** You choose Public, Personal or Intimate
  before anything is sent, for everything at once or file by file, and your
  vault stores the file at that level.
- **It lives in your vault.** The file passes through Adepthood's server on its
  way, and Adepthood keeps no copy of it and shows it to no language model.
  What your vault does with it, and who can reach a managed one, is described
  under [If you use a Creek Vault](#if-you-use-a-creek-vault) and [Operator
  access to a managed vault](#operator-access-to-a-managed-vault). If no vault
  is ready for your account, the file is not read, sorted or kept anywhere.
- **An Intimate file is not brought in.** The app leaves it on your device
  without opening it. If one ever reached Adepthood's server, the server would
  refuse it before your vault is contacted and keep nothing of it, not even a
  receipt. To bring it in, choose another level.
- **Adepthood keeps a receipt.** It holds the file's name, when you sent it and
  how your vault answered, and none of what the file says. The name is stored
  as you typed it, not encrypted. Your receipts are in your export, under
  `upload_receipts`, and are erased with your account.

## Making one page Intimate

Changing a Public or Personal page to **Intimate** keeps the stricter choice in
Adepthood first, then withdraws that page's stable journal identity from a
connected Creek Vault without sending its title or body again. The page's local
corpus copy is withdrawn too. Adepthood clears the remote reference only after
Creek confirms it no longer holds that page anywhere.

If Creek is offline or cannot confirm the removal, Adepthood keeps the page
Intimate and remembers to try the vault again. The editor tells you
the withdrawal is pending: bring the vault online, then choose **Intimate**
again. Repeating the operation is safe.

## Deleting one page

**Journal → the page's Delete.** The shelf asks once, and then the page leaves
your journal. Its copy in the ontologized corpus is withdrawn at the same
moment, so that writing stops being retrieved as context for anything you write
afterwards. If you connected a Creek Vault and that page was mirrored there,
Adepthood also withdraws its stable journal identity before reporting the
delete complete. Creek does not receive the page body during this operation.

If the vault is offline or cannot confirm removal, the page returns to your
shelf and its remote reference is retained. Bring the vault online and delete
the page again; asking twice is safe — nothing is re-sent or revealed.

There is no restore inside the app. The row is not shredded the instant you
confirm — it is marked deleted and kept out of every read path, which is how
the usage audit trail stays intact, and it is cleared when you delete your
account — but nothing in the app exposes it and no support path will bring it
back, so treat a deleted page as gone from Adepthood. If you might want it
later, [take a copy](#taking-a-copy-of-your-writing) first.

Deleting a page does not touch anything else about your account.

## Deleting your account

**Settings → Delete account.** You retype the email address you sign in with,
and the account is erased.

It takes effect on the live service **immediately**, and it **cannot be
undone**. There is no grace period, no deactivation, and no support path to
get any of it back. Backups taken before you delete still hold a copy until
they age out — on our backup schedule, within about 97 days (see "Backups"
below). If you want a copy of your writing, [take it
first](#taking-a-copy-of-your-writing).

You are signed out everywhere: the app on every device stops working at its
next request.

### What is deleted

Everything in the app that is yours:

- Every journal entry, including anything marked Intimate, and the margin
  notes, promoted passages and reflections attached to them.
- Habits, goals, goal groups, check-ins and streaks.
- Practices you assigned yourself, sessions you logged, recipes and tags you
  made.
- Course progress, chapter completions and prompt answers.
- Energy plans, return arcs, invitation history, depth preferences and
  interface state.
- Every private beta report you filed — your words and the small diagnostic
  envelope that travelled with them. Reports older than 180 days are also removed
  when the operator runs the retention sweep, whether or not you delete your
  account; that sweep is run by hand rather than on a timer, so deleting your
  account is the only way to remove a report at a moment you choose. Whatever
  the operator added to your reports goes with them: the triage status, any
  duplicate link, the operator's private notes and the audit trail of who
  changed what. Those are the operator's working notes rather than your
  writing, so they are never shown to you and are not in your export — but
  they do not outlive the report they describe. Your report's words are never
  published. An operator may post a summary in their own words to the
  project's public issue tracker, with only non-identifying technical details
  (category, impact, screen, control or error code, build family, platform,
  viewport class and locale) and the report references; your account identity
  and your own text are never included.
- Your account row itself — email, password hash, display name, wallet
  balances — and every linked Google or Apple sign-in.
- The record of sign-in attempts made with your address, including the IP
  addresses on them.

### What survives, and why

Three things, each for a stated reason:

1. **Practices you contributed to the shared catalogue.** Other people may
   already have them assigned, so the entry stays and stops naming you. The
   same applies to share links you minted: recipients may already hold the URL.
2. **Purchase receipts.** The row stays: retaining a payment record is the
   ordinary GDPR Art. 17(3) exemption. On a purchase linked to your account —
   a licence bound to it, or a token pack credited to it — the email address
   is blanked, and so is the sale record as Gumroad sent it. A purchase never
   linked to any account keeps its email address, because that address is the
   only way it can still be claimed: a token pack bought under your address
   and never credited is matched to you by it if you sign up again with that
   address. Nothing in the row points at an account any more. A course
   licence works differently: the record binding it to your account is erased
   with the account, and the same key can then be redeemed by exactly one new
   account — yours again, or someone you give it to. Access is all that
   transfers; nothing the deleted account held goes with it.
3. **A note that a deletion happened.** Date, an internal id that now names
   nobody, and per-table counts of how many rows went. No content, no address.

The wallet ledger for your own account goes with the account. Ledger rows
recording something you did to *another* account's wallet stay, with you
cleared off them.

### Backups

Deleting your account does not reach into backups. Our backups are the hosting
platform's daily backups, which Railway keeps for 6 days. The operator no
longer makes copies off the platform. A weekly copy off the platform made
before that stopped in October 2026 could be kept for up to 90 days; if any is
left, it is deleted by the operator by hand. Until the operator confirms none
is left, the figure below is the longer one. A backup taken before you deleted
still holds what your account held then, with your writing encrypted in it as
it is in the database. No backup is edited to remove one account. On that schedule, the last copy of your data in
Adepthood's own backups ages out within about 97 days of your deletion. That
bound is Adepthood's alone: each party the privacy policy names keeps what it
received under its own retention.

If the operator ever has to restore the database from a backup taken before
you deleted, that backup still holds your account, so a restore could bring
your data back. The restore procedure has a step that re-applies deletions
made since the backup before the service goes back online, but that step is
still a draft and relies on a record of deletions whose keeping is not yet
settled. <!-- DRAFT for owner (#3063 AC17): once tombstone custody is decided
and the "Suppress resurrected deletions" step in DEPLOYMENT.md is ratified,
replace this paragraph with: "If we ever have to restore from a backup,
we re-apply deletions made since that backup before the service goes back
online." -->

### If you use a Creek Vault

For a vault provisioned by Adepthood, deleting your account submits an
account-scoped teardown request before the local account is erased. Adepthood
then keeps a content-free receipt and retries until Creek confirms the billable
allocation is deleted. The receipt never preserves a vault credential or any
writing.

How long Fly keeps copies of a managed vault's storage after it is deleted
(its volume snapshots) is not settled yet. Until it is, assume such a copy
can outlast the vault for a while, and no number of days is promised here.

For a vault you connected manually, Adepthood has no allocation handle and
cannot run an account-wide purge. Run `creek purge` against that vault to erase
everything it holds. An unreachable vault never delays or blocks deletion of
your Adepthood data; the deletion receipt states whether managed teardown is
pending, confirmed, or manual action remains.

If a page of yours still had a copy in a vault that had not confirmed it
deleted, Adepthood keeps a note for each such copy: an opaque vault identifier
and an entry number, not linked to you, and nothing you wrote. The note is
deleted when that vault confirms the copy gone, or after 97 days at most.

## For maintainers

The export manifest is total by construction: every table in the ORM metadata
must carry a rule saying it is exported (and under what name) or saying why it
is not. Adding a model without adding a rule fails
`test_manifest_covers_the_live_schema`. A missing export rule would not break
the endpoint — it would quietly stop handing back part of somebody's journal,
which is why the check exists rather than a list.

Both features resolve "whose rows are these" through the one predicate in
`backend/src/domain/ownership.py`, so an export and a deletion can never
disagree about what belongs to an account.

The archive is streamed, a keyset page at a time, and every value is read off a
mapped attribute so `EncryptedString` decrypts on the way out.
`test_export_emits_plaintext_and_never_ciphertext` asserts both halves: that the
column really holds ciphertext, and that no `enc::v1::` marker reaches the
archive.

The deletion policy is total by construction: every table in the ORM metadata
must carry an entry saying whether it is erased, anonymised, or untouched, and
why. Adding a model without adding a policy entry fails
`test_policy_covers_the_live_schema`, and the deletion endpoint refuses to run
at all rather than erase part of an account and report success.

The end-to-end test seeds a row into every table the schema allows, deletes one
of two accounts, and then asserts an invariant stated without reference to the
policy: afterwards no column pointing at `user` holds the erased id, and the
address appears nowhere but a purchase receipt never linked to the account.
The second account's rows are counted before and after, so a sweep that took
the whole table fails as loudly as one that took nothing.
