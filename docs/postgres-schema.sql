-- Production PostgreSQL DDL for Savannah Millers Ltd ERP (KRA eTIMS & Companies Act Compliant)
-- Includes ENUMs, JSONB, TSVECTOR full-text document search, BEFORE DELETE hard-delete guards, and audit triggers.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE location_type AS ENUM ('FACTORY', 'SHOP', 'ADMIN', 'BRANCH');
CREATE TYPE user_role_code AS ENUM ('ADMIN', 'FACTORY_MANAGER', 'SHOP_CASHIER', 'ACCOUNTANT', 'AUDITOR_RO');
CREATE TYPE expense_exemption_code AS ENUM (
    'NONE','EMOLUMENTS','IMPORTS','INVESTMENT_ALLOWANCES','INTEREST',
    'AIRLINE_TICKETING','BANK_FEES','FINAL_WHT','NON_RESIDENT_SERVICES'
);
CREATE TYPE retention_class AS ENUM (
    'TAX_5Y','ACCOUNTING_7Y','DIRECTORS_MINUTES_7Y','EMPLOYMENT_POST_EXIT_5Y',
    'IMPORT_EXPORT_5Y','ASSET_LIFETIME','PERMANENT_CONSTITUTIONAL'
);

CREATE TABLE locations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(20) UNIQUE NOT NULL,
    name            VARCHAR(120) NOT NULL,
    type            location_type NOT NULL,
    kra_bhf_id      VARCHAR(10) NOT NULL,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE departments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    location_id     UUID NOT NULL REFERENCES locations(id),
    name            VARCHAR(100) NOT NULL,
    is_prod_line    BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name       VARCHAR(150) NOT NULL,
    email           VARCHAR(150) UNIQUE NOT NULL,
    phone_e164      VARCHAR(20),
    password_hash   TEXT NOT NULL,
    role            user_role_code NOT NULL,
    default_loc_id  UUID REFERENCES locations(id),
    totp_secret_enc BYTEA,
    mfa_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id),
    ip_address      INET NOT NULL,
    user_agent      TEXT,
    login_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    logout_at       TIMESTAMPTZ,
    revoked_reason  TEXT
);

CREATE TABLE audit_logs (
    id              BIGSERIAL PRIMARY KEY,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_user_id   UUID REFERENCES users(id),
    session_id      UUID REFERENCES user_sessions(id),
    table_name      VARCHAR(80) NOT NULL,
    record_id       UUID NOT NULL,
    action          VARCHAR(20) NOT NULL CHECK (action IN ('INSERT','UPDATE','REVERSE','APPROVE','ARCHIVE')),
    old_value       JSONB,
    new_value       JSONB,
    reason          TEXT
);
CREATE INDEX idx_audit_record ON audit_logs (table_name, record_id, occurred_at DESC);

-- Prevent hard deletes on financial, stock, payroll, document, and audit records
CREATE OR REPLACE FUNCTION prevent_hard_delete() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Hard delete prohibited on %. Use reversal journal entries or credit notes.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE financial_years (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label           VARCHAR(20) UNIQUE NOT NULL,
    start_date      DATE NOT NULL,
    end_date        DATE NOT NULL,
    is_closed       BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE fiscal_periods (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fy_id           UUID NOT NULL REFERENCES financial_years(id),
    year_num        SMALLINT NOT NULL,
    month_num       SMALLINT NOT NULL CHECK (month_num BETWEEN 1 AND 12),
    quarter_num     SMALLINT GENERATED ALWAYS AS (((month_num - 1) / 3) + 1) STORED,
    status          VARCHAR(15) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','LOCKED','ARCHIVED')),
    locked_by       UUID REFERENCES users(id),
    locked_at       TIMESTAMPTZ,
    UNIQUE (fy_id, year_num, month_num)
);

CREATE TABLE transaction_categories (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id       UUID REFERENCES transaction_categories(id),
    domain          VARCHAR(20) NOT NULL CHECK (domain IN ('INCOME','EXPENSE','ASSET','EMPLOYEE','TAX')),
    code            VARCHAR(40) UNIQUE NOT NULL,
    name            VARCHAR(100) NOT NULL,
    archive_folder  VARCHAR(150) NOT NULL
);

CREATE TABLE gl_accounts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(20) UNIQUE NOT NULL,
    name            VARCHAR(150) NOT NULL,
    account_type    VARCHAR(20) NOT NULL CHECK (account_type IN ('ASSET','LIABILITY','EQUITY','INCOME','EXPENSE')),
    sub_type        VARCHAR(40),
    is_control_acct BOOLEAN NOT NULL DEFAULT FALSE,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE journal_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entry_no        VARCHAR(40) UNIQUE NOT NULL,
    tx_date         DATE NOT NULL,
    fiscal_period_id UUID NOT NULL REFERENCES fiscal_periods(id),
    location_id     UUID NOT NULL REFERENCES locations(id),
    department_id   UUID REFERENCES departments(id),
    category_id     UUID NOT NULL REFERENCES transaction_categories(id),
    source_module   VARCHAR(30) NOT NULL,
    source_doc_id   UUID NOT NULL,
    description     TEXT NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','REVERSED')),
    reverses_je_id  UUID REFERENCES journal_entries(id),
    created_by      UUID NOT NULL REFERENCES users(id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_no_delete_je BEFORE DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION prevent_hard_delete();

CREATE TABLE journal_lines (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    journal_id      UUID NOT NULL REFERENCES journal_entries(id),
    gl_account_id   UUID NOT NULL REFERENCES gl_accounts(id),
    location_id     UUID NOT NULL REFERENCES locations(id),
    department_id   UUID REFERENCES departments(id),
    debit_kes       NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit_kes >= 0),
    credit_kes      NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit_kes >= 0),
    tax_code        VARCHAR(10),
    CHECK ((debit_kes > 0 AND credit_kes = 0) OR (credit_kes > 0 AND debit_kes = 0))
);
CREATE TRIGGER trg_no_delete_jl BEFORE DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION prevent_hard_delete();

CREATE TABLE documents (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    virtual_path        TEXT NOT NULL,
    storage_key         TEXT NOT NULL,
    sha256_hash         CHAR(64) NOT NULL,
    mime_type           VARCHAR(80) NOT NULL,
    file_size_bytes     BIGINT NOT NULL,
    doc_type            VARCHAR(40) NOT NULL,
    tx_date             DATE NOT NULL,
    counterparty_name   VARCHAR(180),
    ref_number          VARCHAR(80),
    amount_kes          NUMERIC(18,2),
    category_id         UUID REFERENCES transaction_categories(id),
    location_id         UUID REFERENCES locations(id),
    linked_table        VARCHAR(60),
    linked_record_id    UUID,
    retention_class     retention_class NOT NULL,
    retention_clock_start DATE,
    retain_until_date   DATE,
    legal_hold          BOOLEAN NOT NULL DEFAULT FALSE,
    legal_hold_reason   TEXT,
    archive_status      VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (archive_status IN ('ACTIVE','ELIGIBLE_ARCHIVE','ARCHIVED')),
    archive_approved_by UUID REFERENCES users(id),
    ocr_raw_json        JSONB,
    ocr_min_confidence  NUMERIC(5,2),
    ocr_review_status   VARCHAR(20) DEFAULT 'NOT_NEEDED',
    search_vector       TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('english', coalesce(virtual_path,'') || ' ' || coalesce(counterparty_name,'') || ' ' || coalesce(ref_number,'') || ' ' || coalesce(doc_type,''))
    ) STORED,
    uploaded_by         UUID NOT NULL REFERENCES users(id),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_docs_search ON documents USING GIN (search_vector);
CREATE TRIGGER trg_no_delete_docs BEFORE DELETE ON documents FOR EACH ROW EXECUTE FUNCTION prevent_hard_delete();
CREATE TRIGGER trg_no_delete_audit BEFORE DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION prevent_hard_delete();
