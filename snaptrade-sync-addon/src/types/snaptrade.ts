export interface SnapTradeCurrency {
  id?: string;
  code?: string;
  name?: string;
}

export interface SnapTradeSymbol {
  id?: string;
  symbol?: string;
  raw_symbol?: string;
  description?: string | null;
  currency?: SnapTradeCurrency | null;
  exchange?: { mic_code?: string | null; code?: string } | null;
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
  cash?: number | null;
  buying_power?: number | null;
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
  quantity?: number;
  units?: number;
  price?: number | null;
  cost_basis?: number | null;
  market_value?: number | null;
  currency?: string | null;
}

export interface SnapTradeActivity {
  id: string;
  type?: string;
  description?: string | null;
  symbol?: SnapTradeSymbol | null;
  option_symbol?: unknown | null;
  currency_universal_symbol?: unknown | null;
  trade_date?: string;
  settlement_date?: string | null;
  amount?: number | null;
  units?: number | null;
  price?: number | null;
  fee?: number | null;
  currency?: SnapTradeCurrency | null;
}
