# Glossary

Serbian accounting, tax and payment terms used in this roadmap, plus a few of our own.

| Term | Meaning |
| --- | --- |
| **SEF** (Sistem elektronskih faktura) | The Ministry of Finance's e-invoicing system. B2B invoices between Serbian VAT payers are exchanged through it as UBL XML. See [serbia-integrations](serbia-integrations.md#sef-sistem-elektronskih-faktura-e-invoicing). |
| **UBL** | Universal Business Language, the XML standard for invoices. SEF uses UBL 2.1 with a Serbian profile. |
| **Faktura / ulazna faktura** | Invoice / purchase (incoming) invoice. |
| **Avansni račun** | Advance invoice, issued before delivery for a prepayment. |
| **Knjižno odobrenje / knjižno zaduženje** | Credit note / debit note: a supplier's correction that lowers or raises an earlier invoice. |
| **Otpremnica** | Delivery note: the supplier's document listing what was shipped. |
| **E-otpremnica** | Electronic delivery note sent through SEF. Status and timeline are **verify**. |
| **Prijemnica** | Goods receipt: **our** record of what actually arrived, confirmed by café staff. In the product, the `receipt`. |
| **Three-way match** | Comparing invoice ↔ receipt (delivery) ↔ agreed price before paying. |
| **Two-way match** | Invoice ↔ expected amount, for services with no delivery (rent, electricity, telecom). |
| **Hold** | An invoice that failed a blocking check. It cannot be paid until the cause is fixed: correction, credit note or rejection. |
| **Receipt adjustment** | An audited change to a confirmed receipt. It must be made by a different authorized user, with a reason. |
| **ESIR** | Electronic fiscal-receipt issuing software, i.e. the POS cash register app. |
| **PFR (L-PFR / V-PFR)** | Fiscal processor, local or virtual (at the Tax Administration). It signs every fiscal receipt and gives it a PFR receipt number. |
| **Poreska oznaka** | Tax label on a fiscal receipt line (for example Ђ = 20 %, Е = 10 % in the sample data). The full mapping is **verify**. |
| **PDV** | Value-added tax (VAT). General rate 20 %, reduced rate 10 %. |
| **PIB** | Tax identification number. 9 digits with an ISO 7064 MOD 11,10 check digit. |
| **MB** (matični broj) | Company registration number, 8 digits. The check-digit algorithm is **verify**. |
| **APR** | Agencija za privredne registre, the Serbian business register. |
| **NBS** | Narodna banka Srbije, the central bank. It runs the IPS instant-payment system and publishes the IPS QR specification. |
| **IPS QR** | A QR code for instant payments that every Serbian mobile banking app can scan ("IPS skeniraj"). Our universal payment fallback. |
| **Nalog za prenos** | Domestic transfer order, the standard payment form. |
| **Šifra plaćanja** | Payment code on a transfer order. 221 is commonly used for trade in goods. |
| **Model / poziv na broj** | Reference model and reference number on a transfer order. Model 97 means a numeric reference with mod-97 control digits. |
| **Mod-97** | Checksum used for Serbian account numbers and model-97 references (ISO 7064 MOD 97-10). |
| **KUF** (knjiga ulaznih faktura) | Purchase-invoice ledger. Our month-end export is KUF-style. |
| **Konto** | General-ledger account in the Serbian chart of accounts. Phase 2 suggests one per invoice line. |
| **Normativ** | Recipe or bill of materials: how much of each material one product uses (for example espresso = 7 g coffee + 1 sugar). |
| **Knjigovodstvena agencija** | Bookkeeping agency, our first customer. |
| **ZZPL** | Zakon o zaštiti podataka o ličnosti, the Serbian personal data protection law, close to the GDPR. |
| **Poverenik** | The Commissioner for Information of Public Importance and Personal Data Protection, the data-protection supervisor. |
| **DPA** | Data processing agreement between us and each agency (and the chain to their clients). |
| **Zakon o računovodstvu** | Accounting law. It sets how long accounting documents must be kept. |
| **SourceRef** | Our typed pointer from any number to where it came from: an XML field, a text line, an OCR region, a database row, or a user action. |
| **Shadow mode** | (1) A new client runs StockMind alongside their usual process for 2 weeks, without relying on it. (2) A new prompt version runs on live traffic and is logged but not used. |
| **[D] / [A] / [H]** | Tags in [client-flow.md](client-flow.md): deterministic code, agent proposal, human decision. |
