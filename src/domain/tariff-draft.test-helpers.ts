import { emptyTariffDraft } from './tariff-draft'
import type { TariffInput } from './tariff-engine'

/** 测试用：取一份全未知的合法输入。 */
export function emptyTariffInputForTest(market: 'US' | 'EU' | 'JP' | 'UK'): TariffInput {
  return emptyTariffDraft(market)
}
