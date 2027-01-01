export interface MyEnergiHub {
    hubname: string;
    username: string;
    password: string;
    pollInterval: number;
    // Used instead while a Zappi charges or an Eddi heats. Left out means off.
    fastPollInterval?: number;
    accountEmail?: string;
    accountPassword?: string;
}
