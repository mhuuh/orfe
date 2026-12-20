# NanoGPT integration

NanoGPT has its own key field in Settings and its own models in the model picker. Existing model IDs still mean OpenRouter. A local `nanogpt:` model prefix keeps routing unambiguous in saved chats and backups; it is removed before sending to NanoGPT. Missing credentials fail locally; requests never fall back between services. Keys are not included in exported backups or restored from imported ones.

NanoGPT requests go directly to `https://api.nano-gpt.com/api/v1/chat/completions`, with `provider.zdr: true`, `store: false`, and a `redaction` header from the **Mask personal info** switch in Settings: `tinfoil` when on, `off` when off (the default since 2026-12-20). A true header turns redaction on whatever the account or key says, and `off` opts out of their default, so ORFE's switch is the one that counts. With it on, NanoGPT fails closed: a 503 `pii_redaction_unavailable` when the Tinfoil detector is unreachable, slow or fails attestation, which ORFE shows as a plain line pointing at the switch. Credential masking follows NanoGPT's account setting. The live CORS preflight allows only Authorization, Content-Type and redaction; sending the credential-masking override header causes browsers to block the request. They omit ORFE's stable conversation ID and attribution headers, browser referrers, and cookies. Redirects fail rather than forwarding credentials. The production CSP permits only this additional API origin. NanoGPT receives plaintext API content before performing redaction; this is not browser-to-enclave Private Mode.

New NanoGPT chats, and chats first switched from OpenRouter to NanoGPT, start in Plain mode. This excludes the vault, tools, and automatic summaries. Users can turn Plain mode off deliberately. If they do, summaries and history digests for a NanoGPT chat require a NanoGPT summary model; they never silently send the text to the default OpenRouter summary model. Shared vault notes remain shared if the user enables vault tools. Deliberately choosing an OpenRouter reply model in an existing NanoGPT chat sends that chat's context to OpenRouter.

Account settings still matter: turn on **Skip routes that need a stable account ID** in NanoGPT privacy settings, leave API request logging and support diagnostics off, and keep cloud sync off unless wanted. ZDR relies on provider commitments and cannot guarantee provider security or erase account/payment metadata. Media-generation endpoints are not used by this integration.

NanoGPT's detailed model list has per-million prices, which are normalized to ORFE's catalog format, and capability flags, which supply vision and tool support. Unavailable models are excluded. The initial integration uses the model's default reasoning configuration. Catalog entries are not a guarantee of availability under the user's privacy policy: incompatible requests fail. Redaction costs extra; ORFE uses reported USD usage costs when available, and NanoGPT's Usage page is authoritative for billing (missing or non-USD charges are not included in ORFE's dollar total).

Sources checked 2026-12-13:

- [Migration from OpenRouter](https://docs.nano-gpt.com/migrate-from-openrouter)
- [Model catalog and price units](https://docs.nano-gpt.com/api-reference/endpoint/models)
- [PII redaction and Tinfoil processing](https://docs.nano-gpt.com/api-reference/miscellaneous/pii-redaction)
- [Provider routing](https://docs.nano-gpt.com/api-reference/miscellaneous/provider-selection)
- [Privacy policy](https://nano-gpt.com/legal/privacy-policy)

Validation: transport and credential routing tests, backup credential exclusion/preservation, existing unit tests, and a phone-sized end-to-end onboarding/send/reload test using mocked APIs. The end-to-end test also runs against the production build so CSP regressions are detected. A real-key smoke test is separate from these checks.
