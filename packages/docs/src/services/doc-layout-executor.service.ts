/**
 * Copyright 2023-present DreamNum Co., Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
    Disposable,
    type DocumentDataModel,
    DocumentFlavor,
    ICommandService,
    type IDisposable,
    type IDocumentData,
    type ILanguagePack,
    ILogService,
    Inject,
    isInternalEditorID,
    IUniverInstanceService,
    type JSONXActions,
    LocaleService,
    type LocaleType,
    type Nullable,
    toDisposable,
    UniverInstanceType,
} from '@univerjs/core';
import { getDocsCustomBlockRenderViewport, type IDocsCustomBlockRenderViewport, type IDocumentLayoutSessionStartOptions, type IDocumentLayoutStepResult } from '@univerjs/engine-render';
import { BehaviorSubject } from 'rxjs';
import { type IRichTextEditingMutationParams, RichTextEditingMutation } from '../commands/mutations/core-editing.mutation';

export enum DocLayoutExecutorType {
    MAIN_THREAD = 'main-thread',
    WORKER = 'worker',
}

export enum DocLayoutSessionStatus {
    ACCEPTED = 'accepted',
    NOT_FOUND = 'not-found',
    RESNAPSHOT_REQUIRED = 'resnapshot-required',
    SUPERSEDED = 'superseded',
}

export enum DocLayoutExecutorState {
    UNREGISTERED = 'unregistered',
    INITIALIZING = 'initializing',
    ACTIVE = 'active',
    RECOVERING = 'recovering',
    FAILED = 'failed',
}

export interface IDocLayoutExecutorStatus {
    state: DocLayoutExecutorState;
    executor: DocLayoutExecutorType | null;
    diagnostic: string | null;
    recoveryUnitId: string | null;
}

export interface IDocLayoutCreateSessionRequest {
    unitId: string;
    sessionEpoch: number;
    snapshot: IDocumentData;
    modelRevision: number;
    locale: LocaleType;
    localeData?: ILanguagePack;
    direction: 'ltr' | 'rtl';
}

export interface IDocLayoutDisposeSessionRequest {
    unitId: string;
    sessionEpoch: number;
}

export interface IDocLayoutMutationProjection {
    baseRevision: number;
    modelRevision: number;
    actions: JSONXActions;
}

export interface IDocLayoutMountIdentity {
    unitId: string;
    mountId: string;
    mountEpoch: number;
    viewportEpoch: number;
}

export interface IDocLayoutStartRequest extends IDocLayoutMountIdentity {
    metricsRevision: number;
    baseRevision: number;
    modelRevision: number;
    mutations: IDocLayoutMutationProjection[];
    reason: 'initial' | 'edit';
    anchor?: number;
    priorityAnchor?: number;
    invalidation?: IDocumentLayoutSessionStartOptions['invalidation'];
    customBlockViewports: Record<string, IDocsCustomBlockRenderViewport>;
    budgetMs: number;
}

export type IDocLayoutStartResult =
    | { status: DocLayoutSessionStatus.ACCEPTED; step: IDocLayoutStepResult }
    | { status: DocLayoutSessionStatus.NOT_FOUND }
    | { status: DocLayoutSessionStatus.SUPERSEDED }
    | { status: DocLayoutSessionStatus.RESNAPSHOT_REQUIRED; modelRevision: number };

export interface IDocLayoutStepRequest extends IDocLayoutMountIdentity {
    generation: number;
    budgetMs: number;
}

export interface IDocLayoutCancelRequest extends IDocLayoutMountIdentity {
    generation?: number;
}

export type IDocLayoutDisposeMountRequest = IDocLayoutMountIdentity;

export interface IDocLayoutStepResult extends IDocumentLayoutStepResult, IDocLayoutMountIdentity {
    modelRevision: number;
    metricsRevision: number;
}

export interface IDocLayoutExecutor {
    readonly type: DocLayoutExecutorType;
    initialize(): Promise<void>;
    recover(): Promise<void>;
    createSession(request: IDocLayoutCreateSessionRequest): Promise<void>;
    startLayout(request: IDocLayoutStartRequest): Promise<IDocLayoutStartResult>;
    stepLayout(request: IDocLayoutStepRequest): Promise<IDocLayoutStepResult>;
    publishBacklog(request: Omit<IDocLayoutStepRequest, 'budgetMs'>): Promise<IDocLayoutStepResult>;
    cancelLayout(request: IDocLayoutCancelRequest): Promise<void>;
    disposeLayoutMount(request: IDocLayoutDisposeMountRequest): Promise<void>;
    disposeSession(request: IDocLayoutDisposeSessionRequest): Promise<void>;
}

interface IDocLayoutManagedSession {
    sessionEpoch: number;
    modelRevision: number;
    workerRevision: number;
    pendingMutations: IDocLayoutMutationProjection[];
    latestStarts: Map<string, {
        startId: number;
        mountEpoch: number;
        viewportEpoch: number;
    }>;
    queue: Promise<void>;
    needsResnapshot: boolean;
    disposed: boolean;
}

function isRichTextEditingMutationParams(value: unknown): value is IRichTextEditingMutationParams {
    return typeof value === 'object' && value != null &&
        'unitId' in value && typeof value.unitId === 'string' &&
        'actions' in value;
}

function collectCustomBlockViewports(dataModel: DocumentDataModel): Record<string, IDocsCustomBlockRenderViewport> {
    const snapshot = dataModel.getSnapshot();
    const documentStyle = snapshot.documentStyle;
    const viewports: Record<string, IDocsCustomBlockRenderViewport> = {};

    for (const customBlock of snapshot.body?.customBlocks ?? []) {
        const drawing = snapshot.drawings?.[customBlock.blockId];
        if (drawing == null) {
            continue;
        }

        const viewport = getDocsCustomBlockRenderViewport(dataModel.getUnitId(), customBlock.blockId, {
            fallbackHeight: drawing.docTransform.size.height ?? 0,
            fallbackWidth: drawing.docTransform.size.width ?? 0,
            pageMarginLeft: documentStyle.marginLeft,
            pageMarginRight: documentStyle.marginRight,
            pageWidth: documentStyle.pageSize?.width,
        });
        if (viewport != null) {
            viewports[customBlock.blockId] = viewport;
        }
    }

    return viewports;
}

export interface IDocLayoutStartOptions {
    reason: 'initial' | 'edit';
    anchor?: number;
    priorityAnchor?: number;
    invalidation?: IDocumentLayoutSessionStartOptions['invalidation'];
}

export class DocLayoutExecutorService extends Disposable {
    private _executor: Nullable<IDocLayoutExecutor> = null;
    private _recoveryFailure: { diagnostic: string; unitId: string } | null = null;
    private _sessionEpoch = 0;
    private readonly _sessions = new Map<string, IDocLayoutManagedSession>();
    private readonly _executorStatus$ = new BehaviorSubject<IDocLayoutExecutorStatus>({
        state: DocLayoutExecutorState.UNREGISTERED,
        executor: null,
        diagnostic: null,
        recoveryUnitId: null,
    });

    readonly executorStatus$ = this._executorStatus$.asObservable();

    constructor(
        @IUniverInstanceService private readonly _univerInstanceService: IUniverInstanceService,
        @ICommandService private readonly _commandService: ICommandService,
        @Inject(LocaleService) private readonly _localeService: LocaleService,
        @ILogService private readonly _logService: ILogService
    ) {
        super();

        this.disposeWithMe(
            this._univerInstanceService
                .getTypeOfUnitAdded$<DocumentDataModel>(UniverInstanceType.UNIVER_DOC)
                .subscribe(({ unit }) => this._createSessionIfEligible(unit))
        );
        this.disposeWithMe(
            this._univerInstanceService
                .getTypeOfUnitDisposed$<DocumentDataModel>(UniverInstanceType.UNIVER_DOC)
                .subscribe((unit) => this._disposeSession(unit.getUnitId()))
        );
        this.disposeWithMe(this._commandService.onCommandExecuted((command) => {
            if (command.id !== RichTextEditingMutation.id) {
                return;
            }

            const params = command.params;
            if (!isRichTextEditingMutationParams(params)) {
                this._logService.warn('[DocLayoutExecutorService]: ignored malformed document mutation parameters.');
                return;
            }
            this._enqueueCommittedMutation(params);
        }));
        this.disposeWithMe(this._localeService.localeChanged$.subscribe(() => {
            for (const unitId of this._sessions.keys()) {
                const dataModel = this._getEligibleModel(unitId);
                if (dataModel != null) {
                    this._replaceSession(dataModel).catch((error: unknown) => {
                        this._logService.error('[DocLayoutExecutorService]: failed to refresh Worker locale.', error);
                    });
                }
            }
        }));
    }

    register(executor: IDocLayoutExecutor): IDisposable {
        if (this._executor != null) {
            throw new Error('A document layout executor is already registered.');
        }

        this._executor = executor;
        this._recoveryFailure = null;
        this._executorStatus$.next({
            state: DocLayoutExecutorState.INITIALIZING,
            executor: executor.type,
            diagnostic: null,
            recoveryUnitId: null,
        });
        executor.initialize().then(() => {
            if (this._executor === executor) {
                this._executorStatus$.next({
                    state: DocLayoutExecutorState.ACTIVE,
                    executor: executor.type,
                    diagnostic: null,
                    recoveryUnitId: null,
                });
            }
        }).catch((error: unknown) => {
            if (this._executor !== executor) {
                return;
            }
            this._executor = null;
            this._sessions.clear();
            const diagnostic = error instanceof Error ? error.message : String(error);
            this._executorStatus$.next({
                state: DocLayoutExecutorState.FAILED,
                executor: executor.type,
                diagnostic,
                recoveryUnitId: null,
            });
            this._logService.error('[DocLayoutExecutorService]: document layout executor initialization failed.', error);
        });
        for (const unit of this._univerInstanceService.getAllUnitsForType<DocumentDataModel>(UniverInstanceType.UNIVER_DOC)) {
            this._createSessionIfEligible(unit);
        }

        return toDisposable(() => {
            if (this._executor === executor) {
                this._executor = null;
                this._sessions.clear();
                this._executorStatus$.next({
                    state: DocLayoutExecutorState.UNREGISTERED,
                    executor: null,
                    diagnostic: null,
                    recoveryUnitId: null,
                });
            }
        });
    }

    getExecutor(): Nullable<IDocLayoutExecutor> {
        return this._executor;
    }

    getExecutorStatus(): IDocLayoutExecutorStatus {
        return this._executorStatus$.value;
    }

    async recoverExecutor(unitId: string, diagnostic: string): Promise<void> {
        const executor = this._requireExecutor();
        this._executorStatus$.next({
            state: DocLayoutExecutorState.RECOVERING,
            executor: executor.type,
            diagnostic,
            recoveryUnitId: unitId,
        });
        for (const session of this._sessions.values()) {
            session.disposed = true;
        }
        this._sessions.clear();

        try {
            await executor.recover();
        } catch (error) {
            const recoveryDiagnostic = error instanceof Error ? error.message : String(error);
            this._executor = null;
            this._recoveryFailure = { diagnostic: recoveryDiagnostic, unitId };
            this._executorStatus$.next({
                state: DocLayoutExecutorState.RECOVERING,
                executor: executor.type,
                diagnostic: recoveryDiagnostic,
                recoveryUnitId: unitId,
            });
            throw error;
        }
    }

    completeRecovery(unitId: string): void {
        const status = this._executorStatus$.value;
        if (status.state !== DocLayoutExecutorState.RECOVERING || status.recoveryUnitId !== unitId) {
            return;
        }
        const recoveryFailure = this._recoveryFailure?.unitId === unitId
            ? this._recoveryFailure
            : null;
        this._recoveryFailure = null;
        this._executorStatus$.next({
            state: recoveryFailure == null ? DocLayoutExecutorState.ACTIVE : DocLayoutExecutorState.FAILED,
            executor: status.executor,
            diagnostic: recoveryFailure?.diagnostic ?? null,
            recoveryUnitId: null,
        });
    }

    async startLayout(
        identity: IDocLayoutMountIdentity,
        options: IDocLayoutStartOptions,
        budgetMs: number
    ): Promise<IDocLayoutStartResult | null> {
        const { unitId } = identity;
        const executor = this._executor;
        const dataModel = this._getEligibleModel(unitId);
        if (executor == null || dataModel == null) {
            return null;
        }

        let session = this._sessions.get(unitId);
        if (session == null || session.needsResnapshot) {
            session = await this._replaceSession(dataModel);
        }

        let result = await this._startSynchronizedLayout(executor, session, identity, options, budgetMs);
        if (
            result.status === DocLayoutSessionStatus.NOT_FOUND ||
            result.status === DocLayoutSessionStatus.RESNAPSHOT_REQUIRED
        ) {
            session = await this._replaceSession(dataModel);
            result = await this._startSynchronizedLayout(executor, session, identity, options, budgetMs);
        }

        return result;
    }

    stepLayout(request: IDocLayoutStepRequest): Promise<IDocLayoutStepResult> {
        const executor = this._requireExecutor();
        return executor.stepLayout(request);
    }

    publishBacklog(request: Omit<IDocLayoutStepRequest, 'budgetMs'>): Promise<IDocLayoutStepResult> {
        const executor = this._requireExecutor();
        return executor.publishBacklog(request);
    }

    cancelLayout(request: IDocLayoutCancelRequest): Promise<void> {
        const executor = this._executor;
        return executor == null ? Promise.resolve() : executor.cancelLayout(request);
    }

    disposeLayoutMount(request: IDocLayoutDisposeMountRequest): Promise<void> {
        const executor = this._executor;
        const session = this._sessions.get(request.unitId);
        const latestStart = session?.latestStarts.get(request.mountId);
        if (
            latestStart?.mountEpoch === request.mountEpoch &&
            latestStart.viewportEpoch === request.viewportEpoch
        ) {
            session?.latestStarts.delete(request.mountId);
        }
        return executor == null ? Promise.resolve() : executor.disposeLayoutMount(request);
    }

    override dispose(): void {
        const executor = this._executor;
        if (executor != null) {
            for (const [unitId, session] of this._sessions) {
                executor.disposeSession({ unitId, sessionEpoch: session.sessionEpoch }).catch((error: unknown) => {
                    this._logService.error('[DocLayoutExecutorService]: failed to dispose a Worker session.', error);
                });
            }
        }
        this._sessions.clear();
        this._executor = null;
        this._recoveryFailure = null;
        this._executorStatus$.complete();
        super.dispose();
    }

    private _createSessionIfEligible(dataModel: DocumentDataModel): void {
        if (this._executor == null || !this._isEligible(dataModel) || this._sessions.has(dataModel.getUnitId())) {
            return;
        }

        this._replaceSession(dataModel).catch((error: unknown) => {
            this._logService.error('[DocLayoutExecutorService]: failed to create a Worker session.', error);
        });
    }

    private _enqueueCommittedMutation(params: IRichTextEditingMutationParams): void {
        const executor = this._executor;
        const dataModel = this._getEligibleModel(params.unitId);
        if (executor == null || dataModel == null) {
            return;
        }

        const session = this._sessions.get(params.unitId);
        if (session == null) {
            this._replaceSession(dataModel).catch((error: unknown) => {
                this._logService.error('[DocLayoutExecutorService]: failed to snapshot a document mutation.', error);
            });
            return;
        }

        const baseRevision = session.modelRevision;
        const modelRevision = baseRevision + 1;
        session.modelRevision = modelRevision;
        session.pendingMutations.push({
            baseRevision,
            modelRevision,
            actions: params.actions,
        });
    }

    private async _startSynchronizedLayout(
        executor: IDocLayoutExecutor,
        session: IDocLayoutManagedSession,
        identity: IDocLayoutMountIdentity,
        options: IDocLayoutStartOptions,
        budgetMs: number
    ): Promise<IDocLayoutStartResult> {
        const { unitId, mountId } = identity;
        const startId = (session.latestStarts.get(mountId)?.startId ?? 0) + 1;
        const startIdentity = {
            startId,
            mountEpoch: identity.mountEpoch,
            viewportEpoch: identity.viewportEpoch,
        };
        session.latestStarts.set(mountId, startIdentity);
        const startTask = session.queue.then(async () => {
            if (session.disposed || this._executor !== executor) {
                const result: IDocLayoutStartResult = { status: DocLayoutSessionStatus.NOT_FOUND };
                return result;
            }
            if (session.latestStarts.get(mountId) !== startIdentity) {
                const result: IDocLayoutStartResult = { status: DocLayoutSessionStatus.SUPERSEDED };
                return result;
            }

            const mutations = session.pendingMutations.slice();
            const request: IDocLayoutStartRequest = {
                ...identity,
                metricsRevision: startId,
                baseRevision: session.workerRevision,
                modelRevision: session.modelRevision,
                mutations,
                customBlockViewports: collectCustomBlockViewports(this._getRequiredModel(unitId)),
                budgetMs,
                ...options,
            };
            const result = await executor.startLayout(request);
            if (result.status === DocLayoutSessionStatus.ACCEPTED) {
                session.workerRevision = request.modelRevision;
                session.pendingMutations.splice(0, mutations.length);
            } else {
                session.needsResnapshot = true;
            }
            return result;
        });
        session.queue = startTask.then(
            () => undefined,
            (error: unknown) => {
                session.needsResnapshot = true;
                this._logService.error('[DocLayoutExecutorService]: synchronized layout start failed.', error);
            }
        );
        return startTask;
    }

    private async _replaceSession(dataModel: DocumentDataModel): Promise<IDocLayoutManagedSession> {
        const executor = this._requireExecutor();
        const unitId = dataModel.getUnitId();
        const previous = this._sessions.get(unitId);
        if (previous != null) {
            previous.disposed = true;
        }

        const modelRevision = previous?.modelRevision ?? 0;
        const session: IDocLayoutManagedSession = {
            sessionEpoch: ++this._sessionEpoch,
            modelRevision,
            workerRevision: modelRevision,
            pendingMutations: [],
            latestStarts: new Map(),
            queue: Promise.resolve(),
            needsResnapshot: false,
            disposed: false,
        };
        const createTask = executor.createSession({
            unitId,
            sessionEpoch: session.sessionEpoch,
            snapshot: structuredClone(dataModel.getSnapshot()),
            modelRevision,
            locale: this._localeService.getCurrentLocale(),
            localeData: this._localeService.getLocales(),
            direction: this._localeService.getDirection(),
        });
        session.queue = createTask;
        this._sessions.set(unitId, session);
        try {
            await createTask;
        } catch (error) {
            session.needsResnapshot = true;
            throw error;
        }
        return session;
    }

    private _disposeSession(unitId: string): void {
        const session = this._sessions.get(unitId);
        if (session == null) {
            return;
        }

        session.disposed = true;
        this._sessions.delete(unitId);
        this._executor?.disposeSession({ unitId, sessionEpoch: session.sessionEpoch }).catch((error: unknown) => {
            this._logService.error('[DocLayoutExecutorService]: failed to dispose a Worker session.', error);
        });
    }

    private _getEligibleModel(unitId: string): Nullable<DocumentDataModel> {
        const dataModel = this._univerInstanceService.getUnit<DocumentDataModel>(
            unitId,
            UniverInstanceType.UNIVER_DOC
        );
        return dataModel != null && this._isEligible(dataModel) ? dataModel : null;
    }

    private _getRequiredModel(unitId: string): DocumentDataModel {
        const dataModel = this._getEligibleModel(unitId);
        if (dataModel == null) {
            throw new Error(`Eligible document model not found for Worker layout: "${unitId}".`);
        }
        return dataModel;
    }

    private _isEligible(dataModel: DocumentDataModel): boolean {
        if (isInternalEditorID(dataModel.getUnitId())) {
            return false;
        }

        const flavor = dataModel.getSnapshot().documentStyle.documentFlavor;
        return flavor === DocumentFlavor.TRADITIONAL || flavor === DocumentFlavor.MODERN;
    }

    private _requireExecutor(): IDocLayoutExecutor {
        if (this._executor == null) {
            throw new Error('No document layout executor is registered.');
        }
        return this._executor;
    }
}
