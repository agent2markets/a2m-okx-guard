import type { OkxCategory } from '../engine/types.js';

export type ToolActionKind =
  | 'READ'
  | 'WRITE_ORDER'
  | 'WRITE_BATCH'
  | 'WRITE_LEVERAGE'
  | 'WRITE_CANCEL'
  | 'WRITE_TRANSFER'
  | 'WRITE_ADMIN'
  | 'WRITE_BOT_OR_EARN'
  | 'UNKNOWN_MUTATING';

export interface ToolClassification {
  toolName: string;
  action: ToolActionKind;
  category: OkxCategory;
}

const EXPLICIT_READ_TOOLS = new Set<string>([
  'account_get_asset_balance',
  'account_get_balance',
  'account_get_balance_all',
  'account_get_bills',
  'account_get_bills_archive',
  'account_get_config',
  'account_get_max_avail_size',
  'account_get_max_size',
  'account_get_max_withdrawal',
  'account_get_positions',
  'account_get_positions_history',
  'account_get_trade_fee',
  'dca_get_order_details',
  'dca_get_orders',
  'dca_get_positions',
  'dca_get_sub_orders',
  'dcd_get_currency_pairs',
  'dcd_get_order_state',
  'dcd_get_orders',
  'dcd_get_products',
  'earn_get_fixed_earn_products',
  'earn_get_fixed_order_list',
  'earn_get_flash_earn_projects',
  'earn_get_lending_history',
  'earn_get_lending_rate_history',
  'earn_get_savings_balance',
  'event_browse',
  'event_get_events',
  'event_get_fills',
  'event_get_markets',
  'event_get_orders',
  'event_get_series',
  'futures_get_algo_orders',
  'futures_get_fills',
  'futures_get_leverage',
  'futures_get_order',
  'futures_get_orders',
  'futures_get_positions',
  'grid_get_liquidate_price',
  'grid_get_order_details',
  'grid_get_orders',
  'grid_get_positions',
  'grid_get_sub_orders',
  'market_filter',
  'market_filter_oi_change',
  'market_get_candles',
  'market_get_funding_rate',
  'market_get_index_candles',
  'market_get_index_ticker',
  'market_get_indicator',
  'market_get_instruments',
  'market_get_instruments_by_category',
  'market_get_mark_price',
  'market_get_oi_history',
  'market_get_open_interest',
  'market_get_orderbook',
  'market_get_pair_spread',
  'market_get_price_limit',
  'market_get_stock_tokens',
  'market_get_ticker',
  'market_get_tickers',
  'market_get_trades',
  'market_list_indicators',
  'news_get_by_coin',
  'news_get_coin_sentiment',
  'news_get_detail',
  'news_get_domains',
  'news_get_economic_calendar',
  'news_get_latest',
  'news_get_sentiment_ranking',
  'news_list_calendar_regions',
  'news_search',
  'onchain_earn_get_active_orders',
  'onchain_earn_get_offers',
  'onchain_earn_get_order_history',
  'option_get_algo_orders',
  'option_get_fills',
  'option_get_greeks',
  'option_get_instruments',
  'option_get_order',
  'option_get_orders',
  'option_get_positions',
  'recurring_get_order_details',
  'recurring_get_orders',
  'recurring_get_sub_orders',
  'skills_get_categories',
  'skills_search',
  'smart_portfolio_get_order_details',
  'smart_portfolio_get_orders',
  'smart_portfolio_get_recommend_zones',
  'smart_portfolio_get_zones_backtest',
  'smartmoney_get_performance_by_trader',
  'smartmoney_get_signal_overview_by_filter',
  'smartmoney_get_signal_overview_by_trader',
  'smartmoney_get_signal_trend_by_filter',
  'smartmoney_get_signal_trend_by_trader',
  'smartmoney_get_trader_orders_history',
  'smartmoney_get_trader_positions',
  'smartmoney_get_trader_positions_history',
  'smartmoney_get_traders_by_filter',
  'smartmoney_search_trader',
  'spot_get_algo_orders',
  'spot_get_fills',
  'spot_get_order',
  'spot_get_orders',
  'swap_get_algo_orders',
  'swap_get_fills',
  'swap_get_leverage',
  'swap_get_order',
  'swap_get_orders',
  'swap_get_positions',
  'trade_get_history',
]);

function inferCategory(name: string): OkxCategory {
  if (name === 'account_transfer') return 'transfer';
  if (name.startsWith('account_set_')) return 'account_admin';
  if (name.startsWith('spot_')) return 'spot';
  if (name.startsWith('swap_')) return 'swap';
  if (name.startsWith('futures_')) return 'futures';
  if (name.startsWith('option_') || name.startsWith('event_')) return 'option';
  if (name.startsWith('grid_')) return 'grid';
  if (name.startsWith('dca_') || name.startsWith('recurring_')) return 'dca';
  if (name.startsWith('smart_portfolio_')) return 'smart_portfolio';
  if (name.startsWith('earn_') || name.startsWith('onchain_earn_') || name.startsWith('dcd_')) return 'earn';
  return 'unknown';
}

/**
 * Classifies any OKX MCP tool name with a strict fail-closed posture:
 * - Only explicitly verified read-only tools are classified as READ.
 * - Any unknown tool (e.g. introduced by a future OKX ATK upgrade) is treated as UNKNOWN_MUTATING.
 */
export function classifyOkxTool(toolName: string): ToolClassification {
  const name = toolName.trim();
  const category = inferCategory(name);

  if (EXPLICIT_READ_TOOLS.has(name)) {
    return { toolName: name, action: 'READ', category };
  }

  if (name === 'account_transfer') {
    return { toolName: name, action: 'WRITE_TRANSFER', category: 'transfer' };
  }

  if (name === 'account_set_position_mode' || name === 'skills_download') {
    return { toolName: name, action: 'WRITE_ADMIN', category: 'account_admin' };
  }

  if (name.endsWith('_set_leverage')) {
    return { toolName: name, action: 'WRITE_LEVERAGE', category };
  }

  if (
    name.includes('_cancel_') ||
    name.endsWith('_cancel_order') ||
    name.endsWith('_cancel_orders') ||
    name.endsWith('_batch_cancel') ||
    name.endsWith('_stop_order') ||
    name.endsWith('_manual_pause') ||
    name.endsWith('_pause')
  ) {
    return { toolName: name, action: 'WRITE_CANCEL', category };
  }

  if (name.endsWith('_batch_orders') || name.endsWith('_batch_amend')) {
    return { toolName: name, action: 'WRITE_BATCH', category };
  }

  if (
    name.endsWith('_place_order') ||
    name.endsWith('_amend_order') ||
    name.endsWith('_place_algo_order') ||
    name.endsWith('_amend_algo_order') ||
    name.endsWith('_place_move_stop_order') ||
    name.endsWith('_close_position')
  ) {
    return { toolName: name, action: 'WRITE_ORDER', category };
  }

  if (
    category === 'grid' ||
    category === 'dca' ||
    category === 'smart_portfolio' ||
    category === 'earn'
  ) {
    return { toolName: name, action: 'WRITE_BOT_OR_EARN', category };
  }

  return { toolName: name, action: 'UNKNOWN_MUTATING', category: 'unknown' };
}
