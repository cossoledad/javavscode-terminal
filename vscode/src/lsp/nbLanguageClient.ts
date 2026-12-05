/*
  Copyright (c) 2023-2026, Oracle and/or its affiliates.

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
import { workspaceAnalysis } from '../analysis/workspaceAnalysis';
import { LanguageClient, LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';
import { CloseAction, CloseHandlerResult, ConfigurationParams, ConfigurationRequest, DidChangeConfigurationSignature, DocumentSelector, ErrorAction, ErrorHandlerResult, LSPAny, Message, RevealOutputChannelOn } from "vscode-languageclient";
import { createTreeViewService, TreeViewService } from "../views/projects";
import { CancellationToken, Disposable, OutputChannel } from "vscode";
import { extConstants } from "../constants";
import { ConfigurationValueResolver } from '../configurations/configurationValueResolver/configurationValueResolver';
import { userConfigsListenedByServer } from '../configurations/configuration';
import { restartWithJDKLater } from './utils';
import { ExtensionLogger } from '../logger';
import { globalState } from '../globalState';
import { Telemetry } from '../telemetry/telemetry';
import { ResolveConfigType } from '../configurations/configurationValueResolver/types';
import { extractSettingsInformation } from '../configurations/configurationValueResolver/utils';


export class NbLanguageClient extends LanguageClient {
    private _treeViewService: TreeViewService;
    private readonly viewSubscriptions: Disposable[] = [];
    private stopping = false;
    constructor(id: string, name: string, s: ServerOptions, log: OutputChannel, c: LanguageClientOptions) {
        super(id, name, s, c);
        this._treeViewService = createTreeViewService(log, this);
    }

    static build = (serverOptions: ServerOptions, logger: ExtensionLogger,
        analysis?: Awaited<ReturnType<typeof workspaceAnalysis.prepareLaunch>>['options']): NbLanguageClient => {
        let client: NbLanguageClient | undefined;
        let documentSelectors: DocumentSelector = [
            { language: extConstants.LANGUAGE_ID },
            { language: 'properties', pattern: '**/*.properties' },
            { language: 'jackpot-hint' },
            { language: 'xml', pattern: '**/pom.xml' },
            { pattern: '*.gradle' },
            { pattern: '*.gradle.kts' }
        ];

        // Options to control the language client
        let clientOptions: LanguageClientOptions = {
            // Register the server for java documents
            documentSelector: documentSelectors,
            synchronize: {
                configurationSection: userConfigsListenedByServer
            },
            outputChannel: logger.getOutputChannel(),
            revealOutputChannelOn: RevealOutputChannelOn.Never,
            progressOnInitialization: true,
            initializationOptions: {
                workspaceAnalysis: analysis,
                'nbcodeCapabilities': {
                    'statusBarMessageSupport': true,
                    'testResultsSupport': true,
                    'showHtmlPageSupport': true,
                    'wantsJavaSupport': true,
                    'wantsGroovySupport': false,
                    'wantsTelemetryEnabled': Telemetry.getIsTelemetryFeatureAvailable(),
                    'commandPrefix': extConstants.COMMAND_PREFIX,
                    'configurationPrefix': `${extConstants.COMMAND_PREFIX}.`,
                    'altConfigurationPrefix': `${extConstants.COMMAND_PREFIX}.`,
                    'wantsNotebookSupport': true
                }
            },
            middleware: {
                provideCompletionItem: (doc, position, context, token, next) =>
                    !analysis || workspaceAnalysis.acceptsDiagnostics(analysis.id, doc.uri) ? next(doc, position, context, token) : null,
                provideDefinition: (doc, position, token, next) =>
                    !analysis || workspaceAnalysis.acceptsDiagnostics(analysis.id, doc.uri) ? next(doc, position, token) : null,
                provideReferences: (doc, position, context, token, next) =>
                    !analysis || workspaceAnalysis.acceptsDiagnostics(analysis.id, doc.uri) ? next(doc, position, context, token) : null,
                provideInlayHints: (doc, range, token, next) =>
                    !analysis || workspaceAnalysis.acceptsDiagnostics(analysis.id, doc.uri) ? next(doc, range, token) : [],
                provideWorkspaceSymbols: (query, token, next) =>
                    !analysis || workspaceAnalysis.acceptsRequests ? next(query, token) : [],
                handleDiagnostics: (uri, diagnostics, next) => {
                    if (!analysis || workspaceAnalysis.acceptsDiagnostics(analysis.id, uri)) {
                        next(uri, diagnostics);
                    }
                },
                workspace: {
                    configuration: async (params: ConfigurationParams, token: CancellationToken, next: ConfigurationRequest.HandlerSignature) => {
                        const rawValues = await next(params, token) as LSPAny[];

                        const configsToBeResolved: ResolveConfigType[] = [];
                        params.items.forEach((item, index) => {
                            if (item?.section?.trim()) {
                                configsToBeResolved.push({
                                    configKey: item?.section.trim(),
                                    rawValue: rawValues[index],
                                });
                            }
                        });

                        return ConfigurationValueResolver.getInstance().resolveIfNeededBatch(configsToBeResolved);
                    },
                    didChangeConfiguration: async (sections: string[] | undefined, next: DidChangeConfigurationSignature) => {
                        if (!sections || !client) {
                            return next(sections);
                        }

                        return client.sendNotification('workspace/didChangeConfiguration', {
                            settings: await extractSettingsInformation(sections)
                        });
                    }
                }
            },
            errorHandler: {
                error: function (error: Error, _message: Message, count: number): ErrorHandlerResult {
                    return { action: ErrorAction.Continue, message: error.message };
                },
                closed: function (): CloseHandlerResult {
                    logger.warn(`Connection to ${extConstants.SERVER_NAME} closed.`);
                    if (!globalState.isDeactivated() && !globalState.getClientPromise().activationPending) {
                        restartWithJDKLater(10000, false);
                    }
                    return { action: CloseAction.DoNotRestart };
                }
            }
        }

        client = new NbLanguageClient(
            extConstants.NB_LANGUAGE_CLIENT_ID,
            extConstants.NB_LANGUAGE_CLIENT_NAME,
            serverOptions,
            logger.getOutputChannel(),
            clientOptions
        );

        return client;
    }

    findTreeViewService(): TreeViewService {
        return this._treeViewService;
    }

    addViewSubscriptions(...subscriptions: Disposable[]): void {
        if (this.stopping) {
            subscriptions.forEach(subscription => subscription.dispose());
        } else {
            this.viewSubscriptions.push(...subscriptions);
        }
    }

    stop(): Promise<void> {
        this.stopping = true;
        this.viewSubscriptions.splice(0).forEach(subscription => subscription.dispose());
        const r: Promise<void> = super.stop();
        this._treeViewService.dispose();
        return r;
    }

}
