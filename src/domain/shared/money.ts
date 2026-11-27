import Decimal from 'decimal.js';
import { CurrencyMismatchError, InvalidMoneyError } from './domain-error';

/** Formato de dinheiro nos contratos (HTTP, SQS, eventos). */
export interface MoneyProps {
  amount: string;
  currency: string;
}

/**
 * Construtor de Decimal isolado para o domínio.
 *
 * `Decimal.clone` cria uma cópia com configuração própria, para que nenhuma
 * outra parte do código (ou biblioteca) altere a precisão global e afete o
 * dinheiro. Precisão de 40 dígitos significativos é muito acima do que
 * NUMERIC(19,2) guarda, então soma e subtração são sempre exatas.
 */
const Dec = Decimal.clone({ precision: 40, toExpNeg: -40, toExpPos: 40 });

const SCALE = 2;
const ZERO = new Dec('0');

/**
 * Formato aceito na entrada, propositalmente estrito:
 * - exatamente 2 casas decimais ("25.00"; "25" e "25.5" são rejeitados);
 * - sem sinal, sem zeros à esquerda ("01.00"), sem espaços, sem notação científica;
 * - no máximo 17 dígitos inteiros, que é o limite de NUMERIC(19,2) no banco.
 *
 * Por ser estrito, cada valor tem UMA única representação textual — isso
 * importa para o payloadHash da idempotência: "25.0" e "25.00" nunca geram
 * hashes diferentes para o mesmo valor, porque "25.0" nem é aceito.
 */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,16})\.\d{2}$/;

/** ISO-4217: três letras maiúsculas. */
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/**
 * Value Object de dinheiro. Imutável: toda operação devolve uma nova instância.
 *
 * Internamente usa Decimal (base 10), nunca `number` (ponto flutuante binário),
 * porque 0.1 + 0.2 em `number` dá 0.30000000000000004.
 */
export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /**
   * Cria a partir do contrato externo. Rejeita valores negativos: nenhum
   * contrato de entrada aceita dinheiro negativo. Valores negativos só existem
   * como resultado de operações internas (ex.: `negate`, diferença da reconciliação).
   */
  static from(props: MoneyProps): Money {
    if (typeof props.amount !== 'string' || !AMOUNT_PATTERN.test(props.amount)) {
      throw new InvalidMoneyError(
        'amount must be a non-negative decimal string with exactly 2 decimal places',
      );
    }
    Money.assertValidCurrency(props.currency);
    return new Money(new Dec(props.amount), props.currency);
  }

  static zero(currency: string): Money {
    Money.assertValidCurrency(currency);
    return new Money(ZERO, currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value), this.currency);
  }

  negate(): Money {
    return new Money(this.value.negated(), this.currency);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isPositive(): boolean {
    return this.value.greaterThan(ZERO);
  }

  isNegative(): boolean {
    return this.value.lessThan(ZERO);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lessThan(other.value);
  }

  /** Igualdade de valor. Moedas diferentes não são iguais (e não é erro perguntar). */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.equals(other.value);
  }

  toJSON(): MoneyProps {
    return { amount: this.formatAmount(), currency: this.currency };
  }

  toString(): string {
    return `${this.formatAmount()} ${this.currency}`;
  }

  private formatAmount(): string {
    // Decimal preserva o "zero negativo" (-0), que viraria "-0.00".
    // Zero é zero: normalizamos.
    const normalized = this.value.isZero() ? ZERO : this.value;
    return normalized.toFixed(SCALE);
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static assertValidCurrency(currency: unknown): asserts currency is string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidMoneyError('currency must be an ISO-4217 code (3 uppercase letters)');
    }
  }
}
