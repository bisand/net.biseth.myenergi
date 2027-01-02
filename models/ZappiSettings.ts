export interface ZappiSettings {
  powerCalculationMode?: string;
  includeCT1?: boolean;
  includeCT2?: boolean;
  includeCT3?: boolean;
  includeCT4?: boolean;
  includeCT5?: boolean;
  includeCT6?: boolean;
  includeHouseCT1?: boolean;
  includeHouseCT2?: boolean;
  includeHouseCT3?: boolean;
  includeHouseCT4?: boolean;
  includeHouseCT5?: boolean;
  includeHouseCT6?: boolean;
  showNegativeValues?: boolean;
  backfillEnergy?: boolean;
  totalEnergyOffset?: number;
  siteName?: string;
  hubSerial?: string;
  zappiSerial?: string;
}
