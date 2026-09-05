/*
  Copyright (c) 2023-2024, Oracle and/or its affiliates.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

     https://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
*/
import { commands } from "vscode";
import { LOGGER } from "../logger";
import { NbProcessManager } from "./nbProcessManager";
import { clientInit } from "./initializer";
import { NbLanguageClient } from "./nbLanguageClient";
import { globalState } from "../globalState";
import { trustProvider } from "../configurations/trustWorkspace";

export class ClientPromise {
    setClient!: [(c: NbLanguageClient) => void, (err: any) => void];
    client!: Promise<NbLanguageClient>;
    activationPending: boolean = true;

    public initialize = (): void => {
        this.client = new Promise<NbLanguageClient>((clientOK, clientErr) => {
            this.setClient = [
                (c: NbLanguageClient) => {
                    clientOK(c);
                },
                (err: any) => {
                    clientErr(err);
                }
            ];
        });
        // Commands may not yet be awaiting initialization when startup fails.
        void this.client.catch(error => LOGGER.error(`Language client initialization failed: ${error}`));
        this.activationPending = true;
        commands.executeCommand('setContext', 'nbJdkReady', false);
    }

    public initializedSuccessfully = (client: NbLanguageClient) => {
        this.activationPending = false;
        globalState.getClientPromise().setClient[0](client);
        commands.executeCommand('setContext', 'nbJdkReady', true);
    }

    public stopClient = async (): Promise<void> => {
        const testAdapter = globalState.getTestAdapter();
        if (testAdapter) {
            testAdapter.dispose();
            globalState.setTestAdapter(undefined);
        }
        if (!this.client) {
            return Promise.resolve();
        }

        return (await this.client).stop();
    }

    public restartExtension = async (manager: NbProcessManager | null, notifyKill: boolean): Promise<void> => {
        if (this.restarting) { return this.restarting; }
        const currentManager = globalState.getNbProcessManager();
        if (manager && currentManager && manager !== currentManager) { return; }
        this.restarting = this.performRestart(manager, notifyKill);
        try { await this.restarting; } finally { this.restarting = undefined; }
    }

    private restarting?: Promise<void>;

    private performRestart = async (manager: NbProcessManager | null, notifyKill: boolean): Promise<void> => {
        await trustProvider.checkTrust();
        globalState.setDeactivated(true);
        this.activationPending = true;
        await commands.executeCommand('setContext', 'nbJdkReady', false);
        try {
            // Initialization can be pending forever; process termination must remain independent.
            const stop = this.stopClient().catch(error => LOGGER.warn(`Client shutdown: ${error}`));
            await manager?.killProcess(notifyKill);
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([stop, new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]);
            if (timer) { clearTimeout(timer); }
            this.initialize();
            clientInit();
            let startupTimer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([this.client, new Promise<never>((_, reject) => {
                    startupTimer = setTimeout(() => reject(new Error('Language server startup exceeded 60 seconds; check Java logs')), 60000);
                })]);
            } finally { if (startupTimer) { clearTimeout(startupTimer); } }
        } catch (error) {
            this.activationPending = false;
            LOGGER.error(`Language server restart failed: ${error}`);
            throw error;
        }
    }
}
