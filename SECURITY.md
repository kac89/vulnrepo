# Security Policy

## Supported Versions

Security fixes are applied to the latest version only. There are no long-term support branches.

| Version | Supported |
|---|---|
| Latest (main/dev) | Yes |
| Older releases | No |

## Reporting a Vulnerability

If you discover a security vulnerability in VULNRΞPO, please **do not open a public GitHub issue**.

Contact us privately first so we can assess and prepare a fix before public disclosure:

**Email:** [security@vulnrepo.com](mailto:security@vulnrepo.com)

Please include:

- A clear description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept
- The browser, OS, and app version where the issue was observed
- Any suggested mitigations, if applicable

We aim to acknowledge reports within 48 hours and will work with you on a coordinated disclosure timeline.

## Security Architecture

VULNRΞPO is a fully client-side application. The key security properties are:

- All report *content* is encrypted in the browser before being stored or transmitted — findings, descriptions, PoC, attachments, scope, researcher details and settings
- Encryption uses **PBKDF2-SHA-256** (600,000 iterations) for key derivation and **AES-256-GCM** for authenticated encryption
- No plaintext report content is sent to any server by default
- The optional backend API never receives report content in the clear; decryption always happens in the browser
- API credentials are stored encrypted in the browser's IndexedDB (the "API VAULT")

A report is stored as an envelope that keeps a few index fields in cleartext alongside the encrypted payload — see [Cleartext metadata](#cleartext-metadata) below.

## Cleartext metadata

Report content is encrypted in full. The surrounding envelope is not — these fields are stored and transmitted in the clear:

| Field | Discloses |
|---|---|
| `report_id` | That a report exists |
| `report_name` | The report's title — which often names the client |
| `report_createdate`, `report_lastupdate` | When the engagement started and was last touched |
| `report_stats` | The finding count at each severity (total / critical / high / medium / low / info) |

This is a deliberate trade, not an oversight: the **My reports** dashboard sorts, filters and draws severity bars for reports you have not unlocked, and it reads those fields to do it. Encrypting them would require the security key of every report just to list them.

The envelope is readable with no key and no cracking by anyone who can reach the storage: the browser profile on disk, a `.vulnr` export file (the envelope is percent-encoded Base64, **not** encrypted), an optional backend server and its operator, and each report-history snapshot. The findings themselves stay encrypted in every one of those cases.

To avoid disclosing a client through a report name, use a neutral codename and put the real name inside the report body, where it is encrypted. For a handover artifact with no cleartext index in the file, use **Encrypted HTML export**, which places the entire payload — report name included — inside the ciphertext.

## Known Limitations

- Report metadata (name, id, timestamps, per-severity finding counts) is **stored in cleartext** next to the ciphertext — see [Cleartext metadata](#cleartext-metadata)
- Reports encrypted with a forgotten security key **cannot be recovered** — there is no server-side key escrow
- The application **does not work in private/incognito browsing mode** because most browsers block IndexedDB in that context
- The Ollama LLM integration communicates with a locally hosted model; no data is sent to external AI services by default
