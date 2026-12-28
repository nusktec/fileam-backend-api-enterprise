# AI Service API

Server-to-server API for external AI services to pull and update client records (sales, expenses, filings) and retrieve the evidence vault.

## Authentication

All requests require header-based auth:

| Header        | Description                                      |
|---------------|--------------------------------------------------|
| `X-Client-Id` | Client/user ID whose records to access           |
| `X-Api-Secret`| Secret (set via `AI_SERVICE_SECRET` env variable) |

## Endpoints

Base path: `/api/v1/ai`

### GET /records

Fetch records by type.

**Query params:**

| Param      | Required | Description                                      |
|------------|----------|--------------------------------------------------|
| `type`     | Yes      | `sales` \| `expenses` \| `filings` \| `inventory` \| `docs` \| `reports` |
| `page`     | No       | Page number (default: 1)                         |
| `limit`    | No       | Items per page (default: 20, max: 100)           |
| `sortOrder`| No       | `ASC` \| `DESC` (default: DESC)                  |
| `status`   | No       | Filter by status (sales, filings)                |
| `taxType`  | No       | Filter by tax type (filings only)                |
| `dateFrom` | No       | Inclusive start date (ISO)                       |
| `dateTo`   | No       | Inclusive end date (ISO)                         |

**Example:**

```bash
curl -X GET "http://localhost:5000/api/v1/ai/records?type=sales&page=1&limit=20" \
  -H "X-Client-Id: <userId>" \
  -H "X-Api-Secret: <AI_SERVICE_SECRET>"
```

### PATCH /records

Update a single record.

**Body (JSON):**

```json
{
  "type": "sales",
  "id": "<recordId>",
  "payload": {
    "description": "Updated description",
    "status": "Paid"
  }
}
```

**Payload fields by type:**

- **sales:** `description`, `category`, `customerName`, `amount`, `paymentType`, `date`, `vatableIncome`, `serviceIncome`, `status`
- **expenses:** `description`, `category`, `amount`, `vatInclusive`, `vatAmount`, `date`, `receiptUrl`
- **filings:** `status`, `documentUrl`, `submittedAt`, `receiptUrl`

**Example:**

```bash
curl -X PATCH "http://localhost:5000/api/v1/ai/records" \
  -H "Content-Type: application/json" \
  -H "X-Client-Id: <userId>" \
  -H "X-Api-Secret: <AI_SERVICE_SECRET>" \
  -d '{"type":"sales","id":"<saleId>","payload":{"status":"Paid"}}'
```

### GET /evidence-vault/documents

List evidence vault documents for the client (same aggregation as mobile: sales, expenses, assets, payroll, tax filings, reports, plus manual uploads).

**Query params:**

| Param      | Required | Description |
|------------|----------|-------------|
| `search`   | No       | Free-text filter |
| `category` | No       | `all` or hyphenated category (`Sales-Transactions`, `Expense-Transactions`, `Assets`, `Payroll`, `Tax-Filings`, …) |
| `dateFrom` | No       | Inclusive start date (ISO) |
| `dateTo`   | No       | Inclusive end date (ISO) |

**Response `data`:** `{ totalDocuments, documents: VaultDocument[], categoryCounts: { ... }, recordsWithoutProof }`

`recordsWithoutProof` is the same count as `GET /enterprise/compliance/stats?clientId=`. PNG and JPG files are accepted: `mimeType` is `image/png` or `image/jpeg`, and `issue_type` stays null. A real problem sets `issue_type` (`unsupported_file_type`) and a matching `recommendation`.

Document ids are composite for auto entries (e.g. `sale-{uuid}`, `expense-{uuid}`) or `doc-{uuid}` for manual uploads.

```bash
curl -X GET "http://localhost:5000/api/v1/ai/evidence-vault/documents?category=Sales-Transactions" \
  -H "X-Client-Id: <userId>" \
  -H "X-Api-Secret: <AI_SERVICE_SECRET>"
```

### GET /evidence-vault/documents/:id

Fetch a single vault document by composite id.

### GET /evidence-vault/documents/:id/download

- If a stored `documentUrl` exists → JSON `{ url }`.
- Else if a PDF can be generated → binary PDF stream.
- Else → 404.

### GET /tax-statements

Persona tax statement for a calendar year of assessment. Read-only. Does not change filings, records, or tax-payables.

**Query params:**

| Param        | Required | Description |
|--------------|----------|-------------|
| `incomeType` | Yes      | `PAYEE` \| `REMOTE_WORKER` \| `GIG_WORKER` \| `TRADER` \| `SOLOPRENEUR` |
| `year`       | Yes      | Integer calendar year (`2026` → 1 Jan 2026 through 31 Dec 2026) |

**Example:**

```bash
curl -X GET "http://localhost:5000/api/v1/ai/tax-statements?incomeType=PAYEE&year=2026" \
  -H "X-Client-Id: <userId>" \
  -H "X-Api-Secret: <AI_SERVICE_SECRET>"
```

Response `data` includes `incomeType`, `year`, `periodStart`, `periodEnd`, `currency`, then template lines (`incomeStatement` for PAYEE, `profitAndLoss` for the others) and `taxComputation`. Solopreneur also returns `legalStructure` and `liabilityTax`. Amounts are whole naira. Every template line is present, including zeros.
