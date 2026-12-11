import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';

/**
 * Hand-authored, synthetic worked examples that go into the STABLE system prompt of each task
 * (few-shot context for the small models). They are byte-stable on purpose: no dates, years, ids
 * or randomness, so the system block keeps its cache breakpoint. Each `output` is validated with
 * the task's own schema in test/ai-prompts.test.ts. Names and numbers are made up and must never
 * be copied into an answer; the prompt says so.
 */
export interface Example<O> {
  /** What the user message would carry, condensed. */
  facts: string;
  output: O;
}

export const DIAGNOSIS_EXAMPLES: readonly Example<DiagnosisOutput>[] = [
  {
    facts: `Equipamento "Câmara fria A" (1 sonda, porta monitorada). Limite da Sonda 1: máx 5 °C. Agregados dos últimos dias: máximas de 3,8 a 4,2 °C. Alarmes recentes: porta aberta às 14h02 (encerrada 14h19). Evento: temperatura alta na Sonda 1, valor 7,4 °C, limite 5 °C, aberto às 14h12.`,
    output: {
      causeCategory: 'door_or_usage',
      likelyCause:
        'A porta da Câmara fria A ficou aberta por cerca de 17 minutos e a Sonda 1 subiu junto com ela. Antes disso a temperatura estava normal.',
      urgency: 'low',
      recommendedAction:
        '1. Confirme que a porta da Câmara fria A fecha e veda bem. 2. Veja se a Sonda 1 já voltou abaixo de 5 °C. 3. Se voltar sozinha e o alimento ficou menos de 2 horas acima de 5 °C, não precisa descartar nada.',
      confidence: 0.85,
      evidence: [
        'Porta aberta das 14h02 às 14h19.',
        'Sonda 1 chegou a 7,4 °C (limite 5 °C) durante a abertura.',
        'Máximas dos dias anteriores entre 3,8 e 4,2 °C.',
      ],
    },
  },
  {
    facts: `Equipamento "Balcão congelado B" (1 sonda, sem sensor de porta). Limite da Sonda 1: máx -15 °C. Agregados: média de -19 °C e máximas de -18 °C, estáveis nos últimos 7 dias. Nenhum alarme de temperatura. Evento: comportamento anormal do compressor, pontuação 4,1, limite 3,0.`,
    output: {
      causeCategory: 'fan_or_bearing',
      likelyCause:
        'O padrão de vibração e som do compressor do Balcão congelado B mudou em relação ao normal aprendido. Pode ser desgaste de rolamento ou de ventilador, ainda sem efeito na temperatura.',
      urgency: 'medium',
      recommendedAction:
        '1. Agende uma visita de um técnico de refrigeração nos próximos dias. 2. Até lá, ouça se há ruído novo no compressor e mantenha a Sonda 1 sob observação. 3. Não abra a parte elétrica nem mexa no gás.',
      confidence: 0.55,
      evidence: [
        'Alarme de comportamento anormal: pontuação 4,1 contra limite 3,0.',
        'Temperatura estável: média de -19 °C e máximas de -18 °C nos últimos 7 dias.',
      ],
    },
  },
  {
    facts: `Equipamento "Geladeira vertical C" (1 sonda, porta monitorada). Limite da Sonda 1: máx 5 °C. Agregados: máximas de 3,9 / 4,1 / 4,4 / 4,8 / 5,3 °C nos últimos 5 dias, subindo cerca de 0,35 °C por dia, mais alto à tarde. Nenhum alarme de porta. Evento: temperatura alta na Sonda 1, valor 5,6 °C, limite 5 °C.`,
    output: {
      causeCategory: 'condenser_or_airflow',
      likelyCause:
        'A Geladeira vertical C esquenta aos poucos há 5 dias, mais à tarde, sem porta aberta. Isso costuma indicar condensador sujo ou ventilação bloqueada, e o compressor trabalhando mais.',
      urgency: 'high',
      recommendedAction:
        '1. Hoje, verifique se a grade traseira ou inferior está livre e sem poeira. 2. Afaste o equipamento da parede se estiver encostado. 3. Se a Sonda 1 continuar acima de 5 °C, chame um técnico de refrigeração e mude os alimentos mais sensíveis para outro equipamento.',
      confidence: 0.65,
      evidence: [
        'Máximas diárias subindo de 3,9 para 5,3 °C em 5 dias.',
        'Valores mais altos à tarde, nas horas de calor.',
        'Sem alarmes de porta aberta no período.',
        'Sonda 1 em 5,6 °C contra limite de 5 °C.',
      ],
    },
  },
];

export const WEEKLY_EXAMPLES: readonly Example<WeeklyReportOutput>[] = [
  {
    facts: `Local com 2 equipamentos. "Câmara fria A": máximas entre 3,6 e 4,3 °C (limite 5 °C), nenhum alarme. "Balcão congelado B": máximas entre -19 e -17 °C (limite -15 °C), 1 alarme de porta aberta de 6 minutos, já encerrado.`,
    output: {
      summary:
        'Semana tranquila. Os dois equipamentos ficaram dentro dos limites o tempo todo. Houve apenas uma porta aberta por poucos minutos no Balcão congelado B.',
      highlights: [
        'Câmara fria A com máximas entre 3,6 e 4,3 °C, sempre abaixo do limite de 5 °C.',
        'Balcão congelado B com máximas entre -19 e -17 °C, abaixo do limite de -15 °C.',
      ],
      risks: [],
      actions: [
        'Nenhuma ação necessária. Se a porta do Balcão congelado B abrir de novo, confira a vedação.',
      ],
      equipment: [
        { name: 'Câmara fria A', line: 'Estável, sem alarmes.' },
        {
          name: 'Balcão congelado B',
          line: 'Estável; uma porta aberta por 6 minutos, já resolvida.',
        },
      ],
    },
  },
  {
    facts: `Local com 2 equipamentos. "Geladeira vertical C": máximas subindo de 3,9 para 5,3 °C ao longo da semana, 3 alarmes de temperatura alta (um ainda aberto), sem porta aberta. "Câmara fria A": máximas entre 3,7 e 4,2 °C, nenhum alarme.`,
    output: {
      summary:
        'A Câmara fria A foi bem. A Geladeira vertical C preocupa: esquentou dia após dia e fechou a semana acima do limite, com um alarme ainda aberto.',
      highlights: ['Câmara fria A estável, com máximas entre 3,7 e 4,2 °C e nenhum alarme.'],
      risks: [
        {
          equipment: 'Geladeira vertical C',
          risk: 'Máximas subindo de 3,9 para 5,3 °C em 7 dias e 3 alarmes de temperatura alta, sem porta aberta. Pode ser condensador sujo ou falha de refrigeração.',
          urgency: 'high',
        },
      ],
      actions: [
        'Verificar hoje a limpeza e a ventilação da Geladeira vertical C.',
        'Se a temperatura continuar acima do limite, chamar um técnico de refrigeração.',
      ],
      equipment: [
        { name: 'Câmara fria A', line: 'Estável, sem alarmes.' },
        { name: 'Geladeira vertical C', line: 'Esquentando; alarme de temperatura ainda aberto.' },
      ],
    },
  },
  {
    facts: `Local com 2 equipamentos. "Câmara fria A" e "Balcão congelado B": temperaturas dentro dos limites, nenhum alarme. Os dois ficaram sem enviar leituras por 3 horas na terça-feira à noite (queda do Wi-Fi do local).`,
    output: {
      summary:
        'Temperaturas dentro dos limites em toda a semana. Os dois equipamentos ficaram sem enviar leituras por 3 horas na terça à noite, o que aponta para o Wi-Fi do local.',
      highlights: ['Sem alarmes de temperatura em nenhum equipamento.'],
      risks: [
        {
          // Site-wide risk: the equipment name stays empty.
          equipment: '',
          risk: 'Os dois equipamentos perderam a conexão ao mesmo tempo por 3 horas. Nesse período um problema de temperatura passaria sem aviso.',
          urgency: 'medium',
        },
      ],
      actions: ['Verificar o roteador do local e a cobertura do Wi-Fi perto dos equipamentos.'],
      equipment: [
        { name: 'Câmara fria A', line: 'Estável, sem alarmes; 3 horas sem leituras na terça.' },
        {
          name: 'Balcão congelado B',
          line: 'Estável, sem alarmes; 3 horas sem leituras na terça.',
        },
      ],
    },
  },
];

export const QUESTION_EXAMPLES: readonly Example<QuestionOutput>[] = [
  {
    facts: `Equipamento "Câmara fria A", agregados dos últimos 7 dias com máximas entre 3,6 e 4,3 °C e limite de 5 °C. Pergunta: "A câmara está segura para guardar carne?"`,
    output: {
      answer:
        'Pelos dados dos últimos 7 dias, sim: a Câmara fria A ficou entre 3,6 e 4,3 °C no máximo, abaixo do limite de 5 °C. Não houve alarme de temperatura. Isso vale para o período medido; confira se a porta está bem fechada.',
      confidence: 0.8,
      usedData: ['agregados diários dos últimos 7 dias', 'alarmes dos últimos 7 dias'],
    },
  },
];

export const HELP_EXAMPLES: readonly Example<QuestionOutput>[] = [
  {
    facts: `Pergunta: "Se faltar luz, o Sentinela avisa?"`,
    output: {
      answer:
        'Sim. O sensor detecta a queda de energia e o alarme chega por e-mail e aparece no painel. O alarme não depende de inteligência artificial: o sensor e o servidor decidem sozinhos. Hoje os avisos são só por e-mail e painel, ainda não há WhatsApp.',
      confidence: 0.9,
      usedData: ['fatos do produto: alarmes e falta de energia'],
    },
  },
];
