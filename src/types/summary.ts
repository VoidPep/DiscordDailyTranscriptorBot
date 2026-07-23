export interface PersonSummary {
  user: string;
  ontem: string[];
  hoje: string[];
  bloqueios: string[];
}

export interface DailyAction {
  quem: string;
  o_que: string;
}

/** Formato de saída do Claude — MVP.md §9. */
export interface DailySummary {
  participantes: string[];
  por_pessoa: PersonSummary[];
  bloqueios_gerais: string[];
  decisoes: string[];
  acoes: DailyAction[];
  descartado_off_topic: number;
  confianca?: "alta" | "media" | "baixa";
}
