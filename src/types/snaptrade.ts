export interface SnapTradeCurrency {
  id?: string;
  code?: string;
  name?: string;
}

export interface SnapTradeAccount {
  id: string;
  name?: string | null;
  number?: string;
  institution_name?: string;
  created_date?: string;
  sync_status?: {
    transactions?: { first_transaction_date?: string | null };
  } | null;
  balance?: {
    total?: { amount?: number | null; currency?: string } | null;
  } | null;
  status?: string | null;
  raw_type?: string | null;
  account_category?: 'INVESTMENT' | 'DEPOSIT' | 'LOC' | null;
  is_paper?: boolean;
}

export interface SnapTradeBalance {
  currency?: SnapTradeCurrency | null;
  cash?: number | string | null;
  buying_power?: number | string | null;
}

export interface SnapTradePosition {
  instrument?: {
    kind?: string;
    id?: string;
    symbol?: string;
    raw_symbol?: string;
    description?: string | null;
    currency?: string | null;
    exchange?: string | null;
  };
  quantity?: number | string;
  units?: number | string;
  price?: number | string | null;
  cost_basis?: number | string | null;
  market_value?: number | string | null;
  currency?: string | null;
  cash_equivalent?: boolean;
}

export interface SnapTradeSymbol {
  symbol?: string;
  raw_symbol?: string;
  description?: string | null;
  currency?: SnapTradeCurrency | null;
  exchange?: { mic_code?: string | null; code?: string } | null;
  type?: { code?: string | null; description?: string | null } | null;
}

export interface SnapTradeActivity {
  id: string;
  type?: string;
  description?: string | null;
  symbol?: SnapTradeSymbol | null;
  trade_date?: string;
  amount?: number | string | null;
  units?: number | string | null;
  price?: number | string | null;
  fee?: number | string | null;
  currency?: SnapTradeCurrency | null;
}
