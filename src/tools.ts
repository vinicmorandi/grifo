/**
 * The three tools, and the two kinds of tool this project cares about: calls
 * that leave the machine and can fail, and pure calculation that cannot.
 *
 * Every result carries its `source`, because an answer built on a tool has to
 * name where the value came from the same way an answer built on the corpus
 * names the passage it read.
 */

export interface ToolResult {
  ok: boolean;
  /** Where the value came from: an API host, or the calculation itself. */
  source: string;
  data?: Record<string, unknown>;
  error?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, fetchImpl?: typeof fetch): Promise<ToolResult>;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const TIMEOUT_MS = 8000;

/** Revenue ceilings, with the articles they come from in the ingested corpus. */
export const SIMPLES_LIMITS = {
  mei: 81_000,
  microempresa: 360_000,
  empresaPequenoPorte: 4_800_000,
  baseLegal: 'LC 123/2006, art. 3º e art. 18-A, § 1º (redação da LC 155/2016)',
} as const;

export function onlyDigits(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

/** Check digits, so an obviously invalid number never becomes an HTTP request. */
export function isValidCnpj(value: unknown): boolean {
  const digits = onlyDigits(value);
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  const checkDigit = (length: number): number => {
    let weight = length - 7;
    let sum = 0;

    for (let i = 0; i < length; i++) {
      sum += Number(digits[i]) * weight;
      weight -= 1;
      if (weight < 2) weight = 9;
    }

    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };

  return checkDigit(12) === Number(digits[12]) && checkDigit(13) === Number(digits[13]);
}

interface HttpJson {
  status: number;
  body: Record<string, unknown> | null;
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<HttpJson> {
  const response = await fetchImpl(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: response.status, body: null };
  }
}

/** The fields worth putting in a model's context, out of the 48 the API returns. */
function summarizeCompany(body: Record<string, unknown>): Record<string, unknown> {
  const keep = [
    'cnpj',
    'razao_social',
    'nome_fantasia',
    'descricao_situacao_cadastral',
    'data_situacao_cadastral',
    'cnae_fiscal_descricao',
    'porte',
    'municipio',
    'uf',
    'opcao_pelo_simples',
    'data_opcao_pelo_simples',
    'opcao_pelo_mei',
    'capital_social',
  ];

  return Object.fromEntries(keep.filter((key) => key in body).map((key) => [key, body[key]]));
}

export const consultarCnpj: ToolDefinition = {
  name: 'consultar_cnpj',
  description:
    'Consulta a situação cadastral de uma empresa brasileira pelo CNPJ na base pública da Receita Federal, incluindo se ela é optante do Simples Nacional.',
  parameters: {
    type: 'object',
    properties: {
      cnpj: { type: 'string', description: 'O CNPJ, com ou sem pontuação' },
    },
    required: ['cnpj'],
    additionalProperties: false,
  },

  async run(args, fetchImpl = fetch): Promise<ToolResult> {
    const cnpj = onlyDigits(args.cnpj);

    if (!isValidCnpj(cnpj)) {
      return { ok: false, source: 'validação local', error: 'CNPJ inválido: ' + String(args.cnpj) };
    }

    // Same schema on both hosts, so the fallback needs no translation.
    const providers: Array<[string, string]> = [
      ['BrasilAPI', 'https://brasilapi.com.br/api/cnpj/v1/' + cnpj],
      ['minhareceita.org', 'https://minhareceita.org/' + cnpj],
    ];

    const failures: string[] = [];

    for (const [source, url] of providers) {
      try {
        const { status, body } = await getJson(url, fetchImpl);

        if (status === 404) {
          return { ok: false, source, error: 'CNPJ ' + cnpj + ' não encontrado na base da Receita' };
        }
        if (status === 200 && body?.razao_social) {
          return { ok: true, source, data: summarizeCompany(body) };
        }

        failures.push(source + ': HTTP ' + status);
      } catch (error) {
        failures.push(source + ': ' + (error as Error).message);
      }
    }

    return { ok: false, source: 'nenhum provedor', error: failures.join('; ') };
  },
};

export const consultarCep: ToolDefinition = {
  name: 'consultar_cep',
  description: 'Consulta o endereço de um CEP brasileiro.',
  parameters: {
    type: 'object',
    properties: {
      cep: { type: 'string', description: 'O CEP, com ou sem hífen' },
    },
    required: ['cep'],
    additionalProperties: false,
  },

  async run(args, fetchImpl = fetch): Promise<ToolResult> {
    const cep = onlyDigits(args.cep);
    if (cep.length !== 8) {
      return { ok: false, source: 'validação local', error: 'CEP inválido: ' + String(args.cep) };
    }

    const failures: string[] = [];

    try {
      const { status, body } = await getJson(
        'https://brasilapi.com.br/api/cep/v2/' + cep,
        fetchImpl,
      );

      if (status === 200 && body?.street !== undefined) {
        return {
          ok: true,
          source: 'BrasilAPI',
          data: {
            cep,
            logradouro: body.street,
            bairro: body.neighborhood,
            cidade: body.city,
            uf: body.state,
          },
        };
      }

      const detail = body?.message ? ' (' + String(body.message) + ')' : '';
      failures.push('BrasilAPI: HTTP ' + status + detail);
    } catch (error) {
      failures.push('BrasilAPI: ' + (error as Error).message);
    }

    // ViaCEP answers 200 with an "erro" flag for a CEP it does not know.
    try {
      const { status, body } = await getJson('https://viacep.com.br/ws/' + cep + '/json/', fetchImpl);

      if (status === 200 && body && !body.erro && body.logradouro !== undefined) {
        return {
          ok: true,
          source: 'ViaCEP',
          data: {
            cep,
            logradouro: body.logradouro,
            bairro: body.bairro,
            cidade: body.localidade,
            uf: body.uf,
          },
        };
      }

      failures.push('ViaCEP: ' + (body?.erro ? 'CEP não encontrado' : 'HTTP ' + status));
    } catch (error) {
      failures.push('ViaCEP: ' + (error as Error).message);
    }

    return { ok: false, source: 'nenhum provedor', error: failures.join('; ') };
  },
};

export const calcularEnquadramento: ToolDefinition = {
  name: 'calcular_enquadramento',
  description:
    'Calcula, a partir da receita bruta anual, se a empresa cabe nos limites de microempresa ou empresa de pequeno porte do Simples Nacional. Cálculo local, sem consulta externa.',
  parameters: {
    type: 'object',
    properties: {
      receita_bruta_anual: {
        type: 'number',
        description: 'Receita bruta do ano-calendário, em reais',
      },
    },
    required: ['receita_bruta_anual'],
    additionalProperties: false,
  },

  async run(args): Promise<ToolResult> {
    const receita = Number(args.receita_bruta_anual);

    if (!Number.isFinite(receita) || receita < 0) {
      return {
        ok: false,
        source: 'cálculo local',
        error: 'receita bruta anual inválida: ' + String(args.receita_bruta_anual),
      };
    }

    const enquadramento =
      receita <= SIMPLES_LIMITS.microempresa
        ? 'microempresa'
        : receita <= SIMPLES_LIMITS.empresaPequenoPorte
          ? 'empresa de pequeno porte'
          : 'acima do limite do Simples Nacional';

    return {
      ok: true,
      source: 'cálculo local',
      data: {
        receita_bruta_anual: receita,
        enquadramento_por_receita: enquadramento,
        cabe_no_limite_do_mei: receita <= SIMPLES_LIMITS.mei,
        // Revenue is only one of the MEI requirements, and an answer that reads
        // "é MEI" out of revenue alone would be wrong.
        observacao:
          'O enquadramento como MEI exige também requisitos não financeiros, como ser empresário individual e exercer atividade permitida.',
        limites: {
          mei: SIMPLES_LIMITS.mei,
          microempresa: SIMPLES_LIMITS.microempresa,
          empresa_de_pequeno_porte: SIMPLES_LIMITS.empresaPequenoPorte,
        },
        base_legal: SIMPLES_LIMITS.baseLegal,
      },
    };
  },
};

export const TOOLS: ToolDefinition[] = [consultarCnpj, consultarCep, calcularEnquadramento];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}
