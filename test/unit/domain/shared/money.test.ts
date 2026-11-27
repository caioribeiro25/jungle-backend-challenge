import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, InvalidMoneyError } from '../../../../src/domain/shared/domain-error';
import { Money } from '../../../../src/domain/shared/money';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

describe('Money.from — entradas válidas', () => {
  test.each(['0.00', '0.01', '25.00', '1000.50', '99999999999999999.99'])(
    'aceita %s e serializa igual',
    (amount) => {
      expect(brl(amount).toJSON()).toEqual({ amount, currency: 'BRL' });
    },
  );
});

describe('Money.from — entradas inválidas', () => {
  test.each([
    ['string vazia', ''],
    ['texto', 'abc'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['notação científica', '1e2'],
    ['notação científica com casas', '2.50e1'],
    ['sem casas decimais', '25'],
    ['uma casa decimal', '25.5'],
    ['mais de 2 casas', '25.001'],
    ['negativo', '-1.00'],
    ['sinal positivo explícito', '+1.00'],
    ['zero à esquerda', '01.00'],
    ['vírgula como separador', '25,00'],
    ['espaços', ' 25.00 '],
    ['ponto sem parte inteira', '.50'],
    ['acima de NUMERIC(19,2)', '100000000000000000.00'],
  ])('rejeita %s (%p)', (_label, amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  test('rejeita amount que não é string (ex.: number vindo de JSON)', () => {
    expect(() => Money.from({ amount: 25 as unknown as string, currency: 'BRL' })).toThrow(
      InvalidMoneyError,
    );
  });

  test.each(['', 'brl', 'BR', 'BRLL', 'B1L'])('rejeita moeda inválida %p', (currency) => {
    expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
    expect(() => Money.zero(currency)).toThrow(InvalidMoneyError);
  });
});

describe('Money — aritmética exata (sem arredondamento)', () => {
  test('0.10 + 0.20 = 0.30 (em number daria 0.30000000000000004)', () => {
    expect(brl('0.10').add(brl('0.20')).equals(brl('0.30'))).toBe(true);
  });

  test('somar 0.01 cem vezes resulta exatamente 1.00', () => {
    let total = Money.zero('BRL');
    for (let i = 0; i < 100; i++) total = total.add(brl('0.01'));
    expect(total.toJSON().amount).toBe('1.00');
  });

  test('valores no limite de NUMERIC(19,2) não perdem precisão', () => {
    const result = brl('99999999999999999.99').add(brl('0.01'));
    expect(result.toJSON().amount).toBe('100000000000000000.00');
  });

  test('o domínio nunca arredonda: 3 casas são rejeitadas, não arredondadas', () => {
    expect(() => brl('10.005')).toThrow(InvalidMoneyError);
  });

  test('subtract pode resultar negativo (uso interno, ex.: diferença)', () => {
    const diff = brl('20.00').subtract(brl('80.00'));
    expect(diff.isNegative()).toBe(true);
    expect(diff.toJSON().amount).toBe('-60.00');
  });
});

describe('Money — consultas', () => {
  test('isZero / isPositive / isNegative', () => {
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(Money.zero('BRL').isPositive()).toBe(false);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.01').negate().isNegative()).toBe(true);
  });

  test('isLessThan', () => {
    expect(brl('79.99').isLessThan(brl('80.00'))).toBe(true);
    expect(brl('80.00').isLessThan(brl('80.00'))).toBe(false);
  });

  test('equals compara valor e moeda', () => {
    expect(brl('1.00').equals(brl('1.00'))).toBe(true);
    expect(brl('1.00').equals(brl('1.01'))).toBe(false);
    expect(brl('1.00').equals(usd('1.00'))).toBe(false);
  });

  test('negate de zero serializa como "0.00", não "-0.00"', () => {
    expect(Money.zero('BRL').negate().toJSON().amount).toBe('0.00');
  });
});

describe('Money — imutabilidade', () => {
  test('operações devolvem nova instância e não alteram a original', () => {
    const original = brl('100.00');
    const result = original.subtract(brl('80.00'));
    expect(result).not.toBe(original);
    expect(original.toJSON().amount).toBe('100.00');
    expect(result.toJSON().amount).toBe('20.00');
  });

  test('a instância é congelada', () => {
    expect(Object.isFrozen(brl('1.00'))).toBe(true);
  });
});

describe('Money — conflito de moeda', () => {
  test.each([
    ['add', (a: Money, b: Money) => a.add(b)],
    ['subtract', (a: Money, b: Money) => a.subtract(b)],
    ['isLessThan', (a: Money, b: Money) => a.isLessThan(b)],
  ])('%s entre BRL e USD lança CurrencyMismatchError', (_name, op) => {
    expect(() => op(brl('1.00'), usd('1.00'))).toThrow(CurrencyMismatchError);
  });
});

describe('Money — serialização', () => {
  test('JSON.stringify usa o contrato { amount, currency }', () => {
    expect(JSON.stringify(brl('25.00'))).toBe('{"amount":"25.00","currency":"BRL"}');
  });

  test('toString legível', () => {
    expect(brl('25.00').toString()).toBe('25.00 BRL');
  });
});
