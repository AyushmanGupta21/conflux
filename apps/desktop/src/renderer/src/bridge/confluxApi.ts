import { invokeIpc, listenIpc } from "./transport";
import { ipcEvents, type IpcEventPayload, type IpcRequest, type IpcResponse, type IpcResult } from "@conflux/ipc";

/**
 * The only surface the renderer ever touches. Each method forwards to a
 * single, fixed IPC channel — there is no generic "invoke(channel, args)"
 * escape hatch, so the renderer cannot address a channel that was not
 * deliberately exposed here.
 */
const api = {
  app: {
    getVersion: (): Promise<IpcResult<IpcResponse<"app:getVersion">>> =>
      invokeIpc("app:getVersion"),

    ping: (request: IpcRequest<"app:ping">): Promise<IpcResult<IpcResponse<"app:ping">>> =>
      invokeIpc("app:ping", request),

    exportSupportBundle: (
      request: IpcRequest<"app:exportSupportBundle">,
    ): Promise<IpcResult<IpcResponse<"app:exportSupportBundle">>> =>
      invokeIpc("app:exportSupportBundle", request),

    getCrashReport: (): Promise<IpcResult<IpcResponse<"app:getCrashReport">>> =>
      invokeIpc("app:getCrashReport"),
  },

  window: {
    setTaskbarProgress: (
      request: IpcRequest<"window:setTaskbarProgress">,
    ): Promise<IpcResult<IpcResponse<"window:setTaskbarProgress">>> =>
      invokeIpc("window:setTaskbarProgress", request),

    flashFrame: (
      request: IpcRequest<"window:flashFrame">,
    ): Promise<IpcResult<IpcResponse<"window:flashFrame">>> =>
      invokeIpc("window:flashFrame", request),
  },

  authz: {
    checkPermission: (
      request: IpcRequest<"authz:checkPermission">,
    ): Promise<IpcResult<IpcResponse<"authz:checkPermission">>> =>
      invokeIpc("authz:checkPermission", request),

    listMemberships: (
      request: IpcRequest<"authz:listMemberships">,
    ): Promise<IpcResult<IpcResponse<"authz:listMemberships">>> =>
      invokeIpc("authz:listMemberships", request),

    checkResourceAccess: (
      request: IpcRequest<"authz:checkResourceAccess">,
    ): Promise<IpcResult<IpcResponse<"authz:checkResourceAccess">>> =>
      invokeIpc("authz:checkResourceAccess", request),
  },

  enterprise: {
    getOrg: (
      request: IpcRequest<"enterprise:getOrg">,
    ): Promise<IpcResult<IpcResponse<"enterprise:getOrg">>> =>
      invokeIpc("enterprise:getOrg", request),

    updatePolicy: (
      request: IpcRequest<"enterprise:updatePolicy">,
    ): Promise<IpcResult<IpcResponse<"enterprise:updatePolicy">>> =>
      invokeIpc("enterprise:updatePolicy", request),

    listTeams: (
      request: IpcRequest<"enterprise:listTeams">,
    ): Promise<IpcResult<IpcResponse<"enterprise:listTeams">>> =>
      invokeIpc("enterprise:listTeams", request),

    getSsoConfig: (
      request: IpcRequest<"enterprise:getSsoConfig">,
    ): Promise<IpcResult<IpcResponse<"enterprise:getSsoConfig">>> =>
      invokeIpc("enterprise:getSsoConfig", request),

    updateSsoConfig: (
      request: IpcRequest<"enterprise:updateSsoConfig">,
    ): Promise<IpcResult<IpcResponse<"enterprise:updateSsoConfig">>> =>
      invokeIpc("enterprise:updateSsoConfig", request),

    scimSync: (
      request: IpcRequest<"enterprise:scimSync">,
    ): Promise<IpcResult<IpcResponse<"enterprise:scimSync">>> =>
      invokeIpc("enterprise:scimSync", request),
  },

  model: {
    getSettings: (): Promise<IpcResult<IpcResponse<"model:getSettings">>> => invokeIpc("model:getSettings", {}),

    updateSettings: (
      request: IpcRequest<"model:updateSettings">,
    ): Promise<IpcResult<IpcResponse<"model:updateSettings">>> => invokeIpc("model:updateSettings", request),

    setApiKey: (request: IpcRequest<"model:setApiKey">): Promise<IpcResult<IpcResponse<"model:setApiKey">>> =>
      invokeIpc("model:setApiKey", request),

    clearApiKey: (request: IpcRequest<"model:clearApiKey">): Promise<IpcResult<IpcResponse<"model:clearApiKey">>> =>
      invokeIpc("model:clearApiKey", request),

    testConnection: (
      request: IpcRequest<"model:testConnection">,
    ): Promise<IpcResult<IpcResponse<"model:testConnection">>> => invokeIpc("model:testConnection", request),

    listModels: (request: IpcRequest<"model:listModels">): Promise<IpcResult<IpcResponse<"model:listModels">>> =>
      invokeIpc("model:listModels", request),

    setAgentModel: (
      request: IpcRequest<"model:setAgentModel">,
    ): Promise<IpcResult<IpcResponse<"model:setAgentModel">>> => invokeIpc("model:setAgentModel", request),
  },

  auth: {
    getState: (): Promise<IpcResult<IpcResponse<"auth:getState">>> => invokeIpc("auth:getState", {}),

    signIn: (request: IpcRequest<"auth:signIn"> = {}): Promise<IpcResult<IpcResponse<"auth:signIn">>> =>
      invokeIpc("auth:signIn", request),

    cancelSignIn: (): Promise<IpcResult<IpcResponse<"auth:cancelSignIn">>> => invokeIpc("auth:cancelSignIn", {}),

    signOut: (): Promise<IpcResult<IpcResponse<"auth:signOut">>> => invokeIpc("auth:signOut", {}),

    listSessions: (): Promise<IpcResult<IpcResponse<"auth:listSessions">>> => invokeIpc("auth:listSessions", {}),

    revokeSession: (request: IpcRequest<"auth:revokeSession">): Promise<IpcResult<IpcResponse<"auth:revokeSession">>> =>
      invokeIpc("auth:revokeSession", request),
  },

  /** The person's own account settings on this device. */
  account: {
    /** This person's label for this device (opt-in; null when none). */
    getDeviceLabel: (): Promise<IpcResult<IpcResponse<"account:getDeviceLabel">>> => invokeIpc("account:getDeviceLabel", {}),
    /** Sets (or with null / empty, removes) the label teammates see with this person's presence. */
    setDeviceLabel: (request: IpcRequest<"account:setDeviceLabel">): Promise<IpcResult<IpcResponse<"account:setDeviceLabel">>> =>
      invokeIpc("account:setDeviceLabel", request),
  },

  cloud: {
    listProjects: (request: IpcRequest<"cloud:listProjects"> = {}): Promise<IpcResult<IpcResponse<"cloud:listProjects">>> =>
      invokeIpc("cloud:listProjects", request),

    createProject: (request: IpcRequest<"cloud:createProject">): Promise<IpcResult<IpcResponse<"cloud:createProject">>> =>
      invokeIpc("cloud:createProject", request),

    getProject: (request: IpcRequest<"cloud:getProject">): Promise<IpcResult<IpcResponse<"cloud:getProject">>> =>
      invokeIpc("cloud:getProject", request),

    createTask: (request: IpcRequest<"cloud:createTask">): Promise<IpcResult<IpcResponse<"cloud:createTask">>> =>
      invokeIpc("cloud:createTask", request),

    updateTask: (request: IpcRequest<"cloud:updateTask">): Promise<IpcResult<IpcResponse<"cloud:updateTask">>> =>
      invokeIpc("cloud:updateTask", request),

    taskAction: (request: IpcRequest<"cloud:taskAction">): Promise<IpcResult<IpcResponse<"cloud:taskAction">>> =>
      invokeIpc("cloud:taskAction", request),

    getPresence: (request: IpcRequest<"cloud:getPresence">): Promise<IpcResult<IpcResponse<"cloud:getPresence">>> =>
      invokeIpc("cloud:getPresence", request),

    getRealtimeStatus: (): Promise<IpcResult<IpcResponse<"cloud:getRealtimeStatus">>> => invokeIpc("cloud:getRealtimeStatus", {}),

    updatePresence: (request: IpcRequest<"cloud:updatePresence">): Promise<IpcResult<IpcResponse<"cloud:updatePresence">>> =>
      invokeIpc("cloud:updatePresence", request),

    linkWorkspace: (request: IpcRequest<"cloud:linkWorkspace">): Promise<IpcResult<IpcResponse<"cloud:linkWorkspace">>> =>
      invokeIpc("cloud:linkWorkspace", request),

    listInvitations: (): Promise<IpcResult<IpcResponse<"cloud:listInvitations">>> => invokeIpc("cloud:listInvitations", {}),
    respondInvitation: (request: IpcRequest<"cloud:respondInvitation">): Promise<IpcResult<IpcResponse<"cloud:respondInvitation">>> =>
      invokeIpc("cloud:respondInvitation", request),
    listMembers: (request: IpcRequest<"cloud:listMembers">): Promise<IpcResult<IpcResponse<"cloud:listMembers">>> =>
      invokeIpc("cloud:listMembers", request),

    getSharing: (request: IpcRequest<"cloud:getSharing">): Promise<IpcResult<IpcResponse<"cloud:getSharing">>> =>
      invokeIpc("cloud:getSharing", request),

    setSharing: (request: IpcRequest<"cloud:setSharing">): Promise<IpcResult<IpcResponse<"cloud:setSharing">>> =>
      invokeIpc("cloud:setSharing", request),

    addMember: (request: IpcRequest<"cloud:addMember">): Promise<IpcResult<IpcResponse<"cloud:addMember">>> =>
      invokeIpc("cloud:addMember", request),

    removeMember: (request: IpcRequest<"cloud:removeMember">): Promise<IpcResult<IpcResponse<"cloud:removeMember">>> =>
      invokeIpc("cloud:removeMember", request),
  },

  /** Agents of a shared project across every member's devices (docs/plans/multi-device-agents.md). */
  team: {
    getStatus: (request: IpcRequest<"team:getStatus">): Promise<IpcResult<IpcResponse<"team:getStatus">>> =>
      invokeIpc("team:getStatus", request),
    createWorkItem: (request: IpcRequest<"team:createWorkItem">): Promise<IpcResult<IpcResponse<"team:createWorkItem">>> =>
      invokeIpc("team:createWorkItem", request),
    addSubtasks: (request: IpcRequest<"team:addSubtasks">): Promise<IpcResult<IpcResponse<"team:addSubtasks">>> =>
      invokeIpc("team:addSubtasks", request),
    sendMessage: (request: IpcRequest<"team:sendMessage">): Promise<IpcResult<IpcResponse<"team:sendMessage">>> =>
      invokeIpc("team:sendMessage", request),
    getChangeset: (request: IpcRequest<"team:getChangeset">): Promise<IpcResult<IpcResponse<"team:getChangeset">>> =>
      invokeIpc("team:getChangeset", request),
    applyChanges: (request: IpcRequest<"team:applyChanges">): Promise<IpcResult<IpcResponse<"team:applyChanges">>> =>
      invokeIpc("team:applyChanges", request),

    takeTheirs: (request: IpcRequest<"team:takeTheirs">): Promise<IpcResult<IpcResponse<"team:takeTheirs">>> =>
      invokeIpc("team:takeTheirs", request),
    /** Keep your own version of a conflicting file: deletes the teammate's kept copy (nothing in the folder is written). */
    keepMine: (request: IpcRequest<"team:keepMine">): Promise<IpcResult<IpcResponse<"team:keepMine">>> =>
      invokeIpc("team:keepMine", request),
    /** Automatic receive for a project: `ask` (not decided), `on` or `off`. */
    getAutoReceive: (request: IpcRequest<"team:getAutoReceive">): Promise<IpcResult<IpcResponse<"team:getAutoReceive">>> =>
      invokeIpc("team:getAutoReceive", request),
    setAutoReceive: (request: IpcRequest<"team:setAutoReceive">): Promise<IpcResult<IpcResponse<"team:setAutoReceive">>> =>
      invokeIpc("team:setAutoReceive", request),
    exportWorkBranch: (request: IpcRequest<"team:exportWorkBranch">): Promise<IpcResult<IpcResponse<"team:exportWorkBranch">>> =>
      invokeIpc("team:exportWorkBranch", request),
    /** Project files from a teammate: their latest shared files, and what this folder got from them. */
    listChat: (request: IpcRequest<"team:listChat">): Promise<IpcResult<IpcResponse<"team:listChat">>> => invokeIpc("team:listChat", request),
    sendChat: (request: IpcRequest<"team:sendChat">): Promise<IpcResult<IpcResponse<"team:sendChat">>> => invokeIpc("team:sendChat", request),
    listSnapshots: (request: IpcRequest<"team:listSnapshots">): Promise<IpcResult<IpcResponse<"team:listSnapshots">>> =>
      invokeIpc("team:listSnapshots", request),
    /** "Share my project files" (only changed contents are uploaded). */
    publishSnapshot: (request: IpcRequest<"team:publishSnapshot">): Promise<IpcResult<IpcResponse<"team:publishSnapshot">>> =>
      invokeIpc("team:publishSnapshot", request),
    /** "Get project files from <name>": an exact copy, never overwriting work here. */
    importSnapshot: (request: IpcRequest<"team:importSnapshot">): Promise<IpcResult<IpcResponse<"team:importSnapshot">>> =>
      invokeIpc("team:importSnapshot", request),
    /** Their version of a file that conflicted during an import (Compare). */
    getSnapshotFile: (request: IpcRequest<"team:getSnapshotFile">): Promise<IpcResult<IpcResponse<"team:getSnapshotFile">>> =>
      invokeIpc("team:getSnapshotFile", request),
  },

  collab: {
    open: (request: IpcRequest<"collab:open">): Promise<IpcResult<IpcResponse<"collab:open">>> => invokeIpc("collab:open", request),

    update: (request: IpcRequest<"collab:update">): Promise<IpcResult<IpcResponse<"collab:update">>> => invokeIpc("collab:update", request),

    close: (request: IpcRequest<"collab:close">): Promise<IpcResult<IpcResponse<"collab:close">>> => invokeIpc("collab:close", request),

    useDiskVersion: (
      request: IpcRequest<"collab:useDiskVersion">,
    ): Promise<IpcResult<IpcResponse<"collab:useDiskVersion">>> => invokeIpc("collab:useDiskVersion", request),
  },

  update: {
    getState: (): Promise<IpcResult<IpcResponse<"update:getState">>> => invokeIpc("update:getState", {}),

    check: (): Promise<IpcResult<IpcResponse<"update:check">>> => invokeIpc("update:check", {}),

    download: (): Promise<IpcResult<IpcResponse<"update:download">>> => invokeIpc("update:download", {}),

    restart: (request: IpcRequest<"update:restart"> = {}): Promise<IpcResult<IpcResponse<"update:restart">>> =>
      invokeIpc("update:restart", request),

    cancelRestart: (): Promise<IpcResult<IpcResponse<"update:cancelRestart">>> =>
      invokeIpc("update:cancelRestart", {}),

    updateSettings: (
      request: IpcRequest<"update:updateSettings">,
    ): Promise<IpcResult<IpcResponse<"update:updateSettings">>> => invokeIpc("update:updateSettings", request),
  },

  cost: {
    recordUsage: (
      request: IpcRequest<"cost:recordUsage">,
    ): Promise<IpcResult<IpcResponse<"cost:recordUsage">>> =>
      invokeIpc("cost:recordUsage", request),

    getUsageSummary: (
      request: IpcRequest<"cost:getUsageSummary">,
    ): Promise<IpcResult<IpcResponse<"cost:getUsageSummary">>> =>
      invokeIpc("cost:getUsageSummary", request),

    setBudget: (
      request: IpcRequest<"cost:setBudget">,
    ): Promise<IpcResult<IpcResponse<"cost:setBudget">>> =>
      invokeIpc("cost:setBudget", request),

    getBudget: (
      request: IpcRequest<"cost:getBudget">,
    ): Promise<IpcResult<IpcResponse<"cost:getBudget">>> =>
      invokeIpc("cost:getBudget", request),

    checkRunBudget: (
      request: IpcRequest<"cost:checkRunBudget">,
    ): Promise<IpcResult<IpcResponse<"cost:checkRunBudget">>> =>
      invokeIpc("cost:checkRunBudget", request),
  },

  platform: {
    listProjects: (
      request: IpcRequest<"platform:listProjects">,
    ): Promise<IpcResult<IpcResponse<"platform:listProjects">>> =>
      invokeIpc("platform:listProjects", request),

    getProject: (
      request: IpcRequest<"platform:getProject">,
    ): Promise<IpcResult<IpcResponse<"platform:getProject">>> =>
      invokeIpc("platform:getProject", request),

    createProject: (
      request: IpcRequest<"platform:createProject">,
    ): Promise<IpcResult<IpcResponse<"platform:createProject">>> =>
      invokeIpc("platform:createProject", request),

    listTasks: (
      request: IpcRequest<"platform:listTasks">,
    ): Promise<IpcResult<IpcResponse<"platform:listTasks">>> =>
      invokeIpc("platform:listTasks", request),

    getTask: (
      request: IpcRequest<"platform:getTask">,
    ): Promise<IpcResult<IpcResponse<"platform:getTask">>> =>
      invokeIpc("platform:getTask", request),

    createTask: (
      request: IpcRequest<"platform:createTask">,
    ): Promise<IpcResult<IpcResponse<"platform:createTask">>> =>
      invokeIpc("platform:createTask", request),

    updateTask: (
      request: IpcRequest<"platform:updateTask">,
    ): Promise<IpcResult<IpcResponse<"platform:updateTask">>> =>
      invokeIpc("platform:updateTask", request),

    listAgents: (
      request: IpcRequest<"platform:listAgents">,
    ): Promise<IpcResult<IpcResponse<"platform:listAgents">>> =>
      invokeIpc("platform:listAgents", request),

    getAgent: (
      request: IpcRequest<"platform:getAgent">,
    ): Promise<IpcResult<IpcResponse<"platform:getAgent">>> =>
      invokeIpc("platform:getAgent", request),

    registerAgent: (
      request: IpcRequest<"platform:registerAgent">,
    ): Promise<IpcResult<IpcResponse<"platform:registerAgent">>> =>
      invokeIpc("platform:registerAgent", request),

    triggerRun: (
      request: IpcRequest<"platform:triggerRun">,
    ): Promise<IpcResult<IpcResponse<"platform:triggerRun">>> =>
      invokeIpc("platform:triggerRun", request),

    getRun: (
      request: IpcRequest<"platform:getRun">,
    ): Promise<IpcResult<IpcResponse<"platform:getRun">>> =>
      invokeIpc("platform:getRun", request),

    listRuns: (
      request: IpcRequest<"platform:listRuns">,
    ): Promise<IpcResult<IpcResponse<"platform:listRuns">>> =>
      invokeIpc("platform:listRuns", request),

    cancelRun: (
      request: IpcRequest<"platform:cancelRun">,
    ): Promise<IpcResult<IpcResponse<"platform:cancelRun">>> =>
      invokeIpc("platform:cancelRun", request),

    publishEvent: (
      request: IpcRequest<"platform:publishEvent">,
    ): Promise<IpcResult<IpcResponse<"platform:publishEvent">>> =>
      invokeIpc("platform:publishEvent", request),

    getEvents: (
      request: IpcRequest<"platform:getEvents">,
    ): Promise<IpcResult<IpcResponse<"platform:getEvents">>> =>
      invokeIpc("platform:getEvents", request),

    triggerVerification: (
      request: IpcRequest<"platform:triggerVerification">,
    ): Promise<IpcResult<IpcResponse<"platform:triggerVerification">>> =>
      invokeIpc("platform:triggerVerification", request),

    getVerification: (
      request: IpcRequest<"platform:getVerification">,
    ): Promise<IpcResult<IpcResponse<"platform:getVerification">>> =>
      invokeIpc("platform:getVerification", request),

    createApiKey: (
      request: IpcRequest<"platform:createApiKey">,
    ): Promise<IpcResult<IpcResponse<"platform:createApiKey">>> =>
      invokeIpc("platform:createApiKey", request),

    listApiKeys: (
      request: IpcRequest<"platform:listApiKeys">,
    ): Promise<IpcResult<IpcResponse<"platform:listApiKeys">>> =>
      invokeIpc("platform:listApiKeys", request),

    revokeApiKey: (
      request: IpcRequest<"platform:revokeApiKey">,
    ): Promise<IpcResult<IpcResponse<"platform:revokeApiKey">>> =>
      invokeIpc("platform:revokeApiKey", request),

    registerWebhook: (
      request: IpcRequest<"platform:registerWebhook">,
    ): Promise<IpcResult<IpcResponse<"platform:registerWebhook">>> =>
      invokeIpc("platform:registerWebhook", request),

    listWebhooks: (
      request: IpcRequest<"platform:listWebhooks">,
    ): Promise<IpcResult<IpcResponse<"platform:listWebhooks">>> =>
      invokeIpc("platform:listWebhooks", request),

    triggerWebhook: (
      request: IpcRequest<"platform:triggerWebhook">,
    ): Promise<IpcResult<IpcResponse<"platform:triggerWebhook">>> =>
      invokeIpc("platform:triggerWebhook", request),
  },

  ecosystem: {
    publishAgent: (
      request: IpcRequest<"ecosystem:agent:publish">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:publish">>> =>
      invokeIpc("ecosystem:agent:publish", request),

    getAgent: (
      request: IpcRequest<"ecosystem:agent:get">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:get">>> =>
      invokeIpc("ecosystem:agent:get", request),

    listAgents: (
      request: IpcRequest<"ecosystem:agent:list">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:list">>> =>
      invokeIpc("ecosystem:agent:list", request),

    verifyAgent: (
      request: IpcRequest<"ecosystem:agent:verify">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:verify">>> =>
      invokeIpc("ecosystem:agent:verify", request),

    revokeAgent: (
      request: IpcRequest<"ecosystem:agent:revoke">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:revoke">>> =>
      invokeIpc("ecosystem:agent:revoke", request),

    isAgentRevoked: (
      request: IpcRequest<"ecosystem:agent:isRevoked">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:agent:isRevoked">>> =>
      invokeIpc("ecosystem:agent:isRevoked", request),

    publishTool: (
      request: IpcRequest<"ecosystem:tool:publish">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:tool:publish">>> =>
      invokeIpc("ecosystem:tool:publish", request),

    getTool: (
      request: IpcRequest<"ecosystem:tool:get">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:tool:get">>> =>
      invokeIpc("ecosystem:tool:get", request),

    listTools: (
      request: IpcRequest<"ecosystem:tool:list">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:tool:list">>> =>
      invokeIpc("ecosystem:tool:list", request),

    reviewExtension: (
      request: IpcRequest<"ecosystem:extension:review">,
    ): Promise<IpcResult<IpcResponse<"ecosystem:extension:review">>> =>
      invokeIpc("ecosystem:extension:review", request),
  },

  workspace: {
    openFolder: (request?: { path?: string }): Promise<IpcResult<IpcResponse<"workspace:openFolder">>> =>
      invokeIpc("workspace:openFolder", request),

    getActive: (): Promise<IpcResult<IpcResponse<"workspace:getActive">>> =>
      invokeIpc("workspace:getActive"),

    listDirectory: (
      request: IpcRequest<"workspace:listDirectory">,
    ): Promise<IpcResult<IpcResponse<"workspace:listDirectory">>> =>
      invokeIpc("workspace:listDirectory", request),

    listDirectoryLazy: (
      request: IpcRequest<"workspace:listDirectoryLazy">,
    ): Promise<IpcResult<IpcResponse<"workspace:listDirectoryLazy">>> =>
      invokeIpc("workspace:listDirectoryLazy", request),

    getMemoryLimits: (
      request?: IpcRequest<"workspace:getMemoryLimits">,
    ): Promise<IpcResult<IpcResponse<"workspace:getMemoryLimits">>> =>
      invokeIpc("workspace:getMemoryLimits", request),

    configureMemoryLimits: (
      request: IpcRequest<"workspace:configureMemoryLimits">,
    ): Promise<IpcResult<IpcResponse<"workspace:configureMemoryLimits">>> =>
      invokeIpc("workspace:configureMemoryLimits", request),

    readFile: (
      request: IpcRequest<"workspace:readFile">,
    ): Promise<IpcResult<IpcResponse<"workspace:readFile">>> => invokeIpc("workspace:readFile", request),

    writeFile: (
      request: IpcRequest<"workspace:writeFile">,
    ): Promise<IpcResult<IpcResponse<"workspace:writeFile">>> => invokeIpc("workspace:writeFile", request),

    /** The explorer's file actions (the core confines every path to the workspace and refuses `.git`). */
    createFile: (
      request: IpcRequest<"workspace:createFile">,
    ): Promise<IpcResult<IpcResponse<"workspace:createFile">>> => invokeIpc("workspace:createFile", request),

    createDirectory: (
      request: IpcRequest<"workspace:createDirectory">,
    ): Promise<IpcResult<IpcResponse<"workspace:createDirectory">>> =>
      invokeIpc("workspace:createDirectory", request),

    renamePath: (
      request: IpcRequest<"workspace:renamePath">,
    ): Promise<IpcResult<IpcResponse<"workspace:renamePath">>> => invokeIpc("workspace:renamePath", request),

    deletePath: (
      request: IpcRequest<"workspace:deletePath">,
    ): Promise<IpcResult<IpcResponse<"workspace:deletePath">>> => invokeIpc("workspace:deletePath", request),

    listRecent: (
      request: IpcRequest<"workspace:listRecent">,
    ): Promise<IpcResult<IpcResponse<"workspace:listRecent">>> =>
      invokeIpc("workspace:listRecent", request),

    revealInExplorer: (
      request: IpcRequest<"workspace:revealInExplorer">,
    ): Promise<IpcResult<IpcResponse<"workspace:revealInExplorer">>> =>
      invokeIpc("workspace:revealInExplorer", request),

    /** The open tabs with unsaved edits (replaces the last report); teammates' changes are never written under them. */
    setUnsavedPaths: (
      request: IpcRequest<"workspace:setUnsavedPaths">,
    ): Promise<IpcResult<IpcResponse<"workspace:setUnsavedPaths">>> =>
      invokeIpc("workspace:setUnsavedPaths", request),
  },

  editor: {
    getState: (
      request: IpcRequest<"editor:getState">,
    ): Promise<IpcResult<IpcResponse<"editor:getState">>> => invokeIpc("editor:getState", request),

    saveState: (
      request: IpcRequest<"editor:saveState">,
    ): Promise<IpcResult<IpcResponse<"editor:saveState">>> => invokeIpc("editor:saveState", request),
  },

  terminal: {
    listShells: (
      request: IpcRequest<"terminal:listShells">,
    ): Promise<IpcResult<IpcResponse<"terminal:listShells">>> => invokeIpc("terminal:listShells", request),

    create: (
      request: IpcRequest<"terminal:create">,
    ): Promise<IpcResult<IpcResponse<"terminal:create">>> => invokeIpc("terminal:create", request),

    write: (
      request: IpcRequest<"terminal:write">,
    ): Promise<IpcResult<IpcResponse<"terminal:write">>> => invokeIpc("terminal:write", request),

    resize: (
      request: IpcRequest<"terminal:resize">,
    ): Promise<IpcResult<IpcResponse<"terminal:resize">>> => invokeIpc("terminal:resize", request),

    dispose: (
      request: IpcRequest<"terminal:dispose">,
    ): Promise<IpcResult<IpcResponse<"terminal:dispose">>> => invokeIpc("terminal:dispose", request),

    getState: (
      request: IpcRequest<"terminal:getState">,
    ): Promise<IpcResult<IpcResponse<"terminal:getState">>> => invokeIpc("terminal:getState", request),

    saveState: (
      request: IpcRequest<"terminal:saveState">,
    ): Promise<IpcResult<IpcResponse<"terminal:saveState">>> => invokeIpc("terminal:saveState", request),
  },

  git: {
    getStatus: (
      request: IpcRequest<"git:getStatus">,
    ): Promise<IpcResult<IpcResponse<"git:getStatus">>> => invokeIpc("git:getStatus", request),

    getLog: (
      request: IpcRequest<"git:getLog">,
    ): Promise<IpcResult<IpcResponse<"git:getLog">>> => invokeIpc("git:getLog", request),

    getDiff: (
      request: IpcRequest<"git:getDiff">,
    ): Promise<IpcResult<IpcResponse<"git:getDiff">>> => invokeIpc("git:getDiff", request),

    listBranches: (
      request: IpcRequest<"git:listBranches">,
    ): Promise<IpcResult<IpcResponse<"git:listBranches">>> => invokeIpc("git:listBranches", request),

    switchBranch: (
      request: IpcRequest<"git:switchBranch">,
    ): Promise<IpcResult<IpcResponse<"git:switchBranch">>> => invokeIpc("git:switchBranch", request),

    clone: (
      request: IpcRequest<"git:clone">,
    ): Promise<IpcResult<IpcResponse<"git:clone">>> => invokeIpc("git:clone", request),

    init: (
      request: IpcRequest<"git:init">,
    ): Promise<IpcResult<IpcResponse<"git:init">>> => invokeIpc("git:init", request),

    stage: (
      request: IpcRequest<"git:stage">,
    ): Promise<IpcResult<IpcResponse<"git:stage">>> => invokeIpc("git:stage", request),

    unstage: (
      request: IpcRequest<"git:unstage">,
    ): Promise<IpcResult<IpcResponse<"git:unstage">>> => invokeIpc("git:unstage", request),

    commit: (
      request: IpcRequest<"git:commit">,
    ): Promise<IpcResult<IpcResponse<"git:commit">>> => invokeIpc("git:commit", request),

    fetch: (
      request: IpcRequest<"git:fetch">,
    ): Promise<IpcResult<IpcResponse<"git:fetch">>> => invokeIpc("git:fetch", request),

    pull: (
      request: IpcRequest<"git:pull">,
    ): Promise<IpcResult<IpcResponse<"git:pull">>> => invokeIpc("git:pull", request),

    push: (
      request: IpcRequest<"git:push">,
    ): Promise<IpcResult<IpcResponse<"git:push">>> => invokeIpc("git:push", request),

    getCommitProvenance: (
      request: IpcRequest<"git:getCommitProvenance">,
    ): Promise<IpcResult<IpcResponse<"git:getCommitProvenance">>> =>
      invokeIpc("git:getCommitProvenance", request),

    requestPushApproval: (
      request: IpcRequest<"git:requestPushApproval">,
    ): Promise<IpcResult<IpcResponse<"git:requestPushApproval">>> =>
      invokeIpc("git:requestPushApproval", request),

    approvePush: (
      request: IpcRequest<"git:approvePush">,
    ): Promise<IpcResult<IpcResponse<"git:approvePush">>> =>
      invokeIpc("git:approvePush", request),

    rejectPush: (
      request: IpcRequest<"git:rejectPush">,
    ): Promise<IpcResult<IpcResponse<"git:rejectPush">>> =>
      invokeIpc("git:rejectPush", request),

    getPushApprovals: (
      request: IpcRequest<"git:getPushApprovals">,
    ): Promise<IpcResult<IpcResponse<"git:getPushApprovals">>> =>
      invokeIpc("git:getPushApprovals", request),

    createPullRequest: (
      request: IpcRequest<"git:createPullRequest">,
    ): Promise<IpcResult<IpcResponse<"git:createPullRequest">>> =>
      invokeIpc("git:createPullRequest", request),

    getPullRequests: (
      request: IpcRequest<"git:getPullRequests">,
    ): Promise<IpcResult<IpcResponse<"git:getPullRequests">>> =>
      invokeIpc("git:getPullRequests", request),

    getPullRequestDetails: (
      request: IpcRequest<"git:getPullRequestDetails">,
    ): Promise<IpcResult<IpcResponse<"git:getPullRequestDetails">>> =>
      invokeIpc("git:getPullRequestDetails", request),

    updatePullRequest: (
      request: IpcRequest<"git:updatePullRequest">,
    ): Promise<IpcResult<IpcResponse<"git:updatePullRequest">>> =>
      invokeIpc("git:updatePullRequest", request),

    mergePullRequest: (
      request: IpcRequest<"git:mergePullRequest">,
    ): Promise<IpcResult<IpcResponse<"git:mergePullRequest">>> =>
      invokeIpc("git:mergePullRequest", request),

    addReviewComment: (
      request: IpcRequest<"git:addReviewComment">,
    ): Promise<IpcResult<IpcResponse<"git:addReviewComment">>> =>
      invokeIpc("git:addReviewComment", request),

    listReviewComments: (
      request: IpcRequest<"git:listReviewComments">,
    ): Promise<IpcResult<IpcResponse<"git:listReviewComments">>> =>
      invokeIpc("git:listReviewComments", request),

    resolveReviewComment: (
      request: IpcRequest<"git:resolveReviewComment">,
    ): Promise<IpcResult<IpcResponse<"git:resolveReviewComment">>> =>
      invokeIpc("git:resolveReviewComment", request),

    recordCheckRun: (
      request: IpcRequest<"git:recordCheckRun">,
    ): Promise<IpcResult<IpcResponse<"git:recordCheckRun">>> =>
      invokeIpc("git:recordCheckRun", request),

    listCheckRuns: (
      request: IpcRequest<"git:listCheckRuns">,
    ): Promise<IpcResult<IpcResponse<"git:listCheckRuns">>> =>
      invokeIpc("git:listCheckRuns", request),

    setBranchProtection: (
      request: IpcRequest<"git:setBranchProtection">,
    ): Promise<IpcResult<IpcResponse<"git:setBranchProtection">>> =>
      invokeIpc("git:setBranchProtection", request),

    getBranchProtections: (
      request: IpcRequest<"git:getBranchProtections">,
    ): Promise<IpcResult<IpcResponse<"git:getBranchProtections">>> =>
      invokeIpc("git:getBranchProtections", request),

    evaluateBranchProtection: (
      request: IpcRequest<"git:evaluateBranchProtection">,
    ): Promise<IpcResult<IpcResponse<"git:evaluateBranchProtection">>> =>
      invokeIpc("git:evaluateBranchProtection", request),
  },

  gitRemote: {
    listConnections: (
      request: IpcRequest<"git:remote:listConnections"> = {},
    ): Promise<IpcResult<IpcResponse<"git:remote:listConnections">>> =>
      invokeIpc("git:remote:listConnections", request),

    connect: (
      request: IpcRequest<"git:remote:connect">,
    ): Promise<IpcResult<IpcResponse<"git:remote:connect">>> =>
      invokeIpc("git:remote:connect", request),

    disconnect: (
      request: IpcRequest<"git:remote:disconnect">,
    ): Promise<IpcResult<IpcResponse<"git:remote:disconnect">>> =>
      invokeIpc("git:remote:disconnect", request),

    testConnection: (
      request: IpcRequest<"git:remote:testConnection">,
    ): Promise<IpcResult<IpcResponse<"git:remote:testConnection">>> =>
      invokeIpc("git:remote:testConnection", request),

    discoverRepositories: (
      request: IpcRequest<"git:remote:discoverRepositories"> = {},
    ): Promise<IpcResult<IpcResponse<"git:remote:discoverRepositories">>> =>
      invokeIpc("git:remote:discoverRepositories", request),

    getRepository: (
      request: IpcRequest<"git:remote:getRepository">,
    ): Promise<IpcResult<IpcResponse<"git:remote:getRepository">>> =>
      invokeIpc("git:remote:getRepository", request),

    syncMetadata: (
      request: IpcRequest<"git:remote:syncMetadata">,
    ): Promise<IpcResult<IpcResponse<"git:remote:syncMetadata">>> =>
      invokeIpc("git:remote:syncMetadata", request),

    linkWorkspace: (
      request: IpcRequest<"git:remote:linkWorkspace">,
    ): Promise<IpcResult<IpcResponse<"git:remote:linkWorkspace">>> =>
      invokeIpc("git:remote:linkWorkspace", request),

    getWorkspaceLink: (
      request: IpcRequest<"git:remote:getWorkspaceLink">,
    ): Promise<IpcResult<IpcResponse<"git:remote:getWorkspaceLink">>> =>
      invokeIpc("git:remote:getWorkspaceLink", request),
  },

  agent: {
    listAgents: (
      request: IpcRequest<"agent:listAgents">,
    ): Promise<IpcResult<IpcResponse<"agent:listAgents">>> => invokeIpc("agent:listAgents", request),

    createAgent: (
      request: IpcRequest<"agent:createAgent">,
    ): Promise<IpcResult<IpcResponse<"agent:createAgent">>> => invokeIpc("agent:createAgent", request),

    renameAgent: (
      request: IpcRequest<"agent:renameAgent">,
    ): Promise<IpcResult<IpcResponse<"agent:renameAgent">>> => invokeIpc("agent:renameAgent", request),

    closeAgent: (
      request: IpcRequest<"agent:closeAgent">,
    ): Promise<IpcResult<IpcResponse<"agent:closeAgent">>> => invokeIpc("agent:closeAgent", request),

    startRun: (
      request: IpcRequest<"agent:startRun">,
    ): Promise<IpcResult<IpcResponse<"agent:startRun">>> => invokeIpc("agent:startRun", request),

    pauseRun: (
      request: IpcRequest<"agent:pauseRun">,
    ): Promise<IpcResult<IpcResponse<"agent:pauseRun">>> => invokeIpc("agent:pauseRun", request),

    resumeRun: (
      request: IpcRequest<"agent:resumeRun">,
    ): Promise<IpcResult<IpcResponse<"agent:resumeRun">>> => invokeIpc("agent:resumeRun", request),

    stopRun: (
      request: IpcRequest<"agent:stopRun">,
    ): Promise<IpcResult<IpcResponse<"agent:stopRun">>> => invokeIpc("agent:stopRun", request),

    approveToolCall: (
      request: IpcRequest<"agent:approveToolCall">,
    ): Promise<IpcResult<IpcResponse<"agent:approveToolCall">>> =>
      invokeIpc("agent:approveToolCall", request),

    getRunHistory: (
      request: IpcRequest<"agent:getRunHistory">,
    ): Promise<IpcResult<IpcResponse<"agent:getRunHistory">>> =>
      invokeIpc("agent:getRunHistory", request),

    redirectRun: (
      request: IpcRequest<"agent:redirectRun">,
    ): Promise<IpcResult<IpcResponse<"agent:redirectRun">>> =>
      invokeIpc("agent:redirectRun", request),

    getRunDetail: (
      request: IpcRequest<"agent:getRunDetail">,
    ): Promise<IpcResult<IpcResponse<"agent:getRunDetail">>> =>
      invokeIpc("agent:getRunDetail", request),
  },

  intent: {
    list: (
      request: IpcRequest<"intent:list">,
    ): Promise<IpcResult<IpcResponse<"intent:list">>> => invokeIpc("intent:list", request),
  },

  claim: {
    list: (
      request: IpcRequest<"claim:list">,
    ): Promise<IpcResult<IpcResponse<"claim:list">>> => invokeIpc("claim:list", request),
  },

  dependency: {
    create: (
      request: IpcRequest<"dependency:create">,
    ): Promise<IpcResult<IpcResponse<"dependency:create">>> =>
      invokeIpc("dependency:create", request),

    list: (
      request: IpcRequest<"dependency:list">,
    ): Promise<IpcResult<IpcResponse<"dependency:list">>> => invokeIpc("dependency:list", request),

    traverseImpact: (
      request: IpcRequest<"dependency:traverseImpact">,
    ): Promise<IpcResult<IpcResponse<"dependency:traverseImpact">>> =>
      invokeIpc("dependency:traverseImpact", request),
  },

  conflict: {
    list: (
      request: IpcRequest<"conflict:list">,
    ): Promise<IpcResult<IpcResponse<"conflict:list">>> => invokeIpc("conflict:list", request),

    resolve: (
      request: IpcRequest<"conflict:resolve">,
    ): Promise<IpcResult<IpcResponse<"conflict:resolve">>> => invokeIpc("conflict:resolve", request),
  },

  verification: {
    run: (
      request: IpcRequest<"verification:run">,
    ): Promise<IpcResult<IpcResponse<"verification:run">>> => invokeIpc("verification:run", request),

    runGraph: (
      request: IpcRequest<"verification:runGraph">,
    ): Promise<IpcResult<IpcResponse<"verification:runGraph">>> => invokeIpc("verification:runGraph", request),

    recordHumanReview: (
      request: IpcRequest<"verification:recordHumanReview">,
    ): Promise<IpcResult<IpcResponse<"verification:recordHumanReview">>> =>
      invokeIpc("verification:recordHumanReview", request),

    getEvidence: (
      request: IpcRequest<"verification:getEvidence">,
    ): Promise<IpcResult<IpcResponse<"verification:getEvidence">>> =>
      invokeIpc("verification:getEvidence", request),

    getCacheStats: (
      request: IpcRequest<"verification:getCacheStats">,
    ): Promise<IpcResult<IpcResponse<"verification:getCacheStats">>> =>
      invokeIpc("verification:getCacheStats", request),

    getLatest: (
      request: IpcRequest<"verification:getLatest">,
    ): Promise<IpcResult<IpcResponse<"verification:getLatest">>> =>
      invokeIpc("verification:getLatest", request),

    list: (
      request: IpcRequest<"verification:list">,
    ): Promise<IpcResult<IpcResponse<"verification:list">>> => invokeIpc("verification:list", request),
  },

  search: {
    query: (
      request: IpcRequest<"search:query">,
    ): Promise<IpcResult<IpcResponse<"search:query">>> => invokeIpc("search:query", request),

    getIndexingStatus: (
      request: IpcRequest<"search:getIndexingStatus"> = {},
    ): Promise<IpcResult<IpcResponse<"search:getIndexingStatus">>> =>
      invokeIpc("search:getIndexingStatus", request),
  },

  toolchain: {
    detect: (
      request: IpcRequest<"toolchain:detect">,
    ): Promise<IpcResult<IpcResponse<"toolchain:detect">>> => invokeIpc("toolchain:detect", request),
  },

  wsl: {
    getStatus: (
      request: IpcRequest<"wsl:getStatus">,
    ): Promise<IpcResult<IpcResponse<"wsl:getStatus">>> => invokeIpc("wsl:getStatus", request),

    listDistros: (
      request: IpcRequest<"wsl:listDistros">,
    ): Promise<IpcResult<IpcResponse<"wsl:listDistros">>> => invokeIpc("wsl:listDistros", request),
  },

  policy: {
    get: (
      request: IpcRequest<"policy:get">,
    ): Promise<IpcResult<IpcResponse<"policy:get">>> => invokeIpc("policy:get", request),

    updateProjectPolicy: (
      request: IpcRequest<"policy:updateProjectPolicy">,
    ): Promise<IpcResult<IpcResponse<"policy:updateProjectPolicy">>> =>
      invokeIpc("policy:updateProjectPolicy", request),
  },

  approval: {
    list: (
      request: IpcRequest<"approval:list">,
    ): Promise<IpcResult<IpcResponse<"approval:list">>> => invokeIpc("approval:list", request),

    decide: (
      request: IpcRequest<"approval:decide">,
    ): Promise<IpcResult<IpcResponse<"approval:decide">>> => invokeIpc("approval:decide", request),
  },

  permission: {
    list: (
      request: IpcRequest<"permission:list">,
    ): Promise<IpcResult<IpcResponse<"permission:list">>> => invokeIpc("permission:list", request),

    revoke: (
      request: IpcRequest<"permission:revoke">,
    ): Promise<IpcResult<IpcResponse<"permission:revoke">>> =>
      invokeIpc("permission:revoke", request),
  },

  brain: {
    create: (
      request: IpcRequest<"brain:create">,
    ): Promise<IpcResult<IpcResponse<"brain:create">>> => invokeIpc("brain:create", request),

    get: (
      request: IpcRequest<"brain:get">,
    ): Promise<IpcResult<IpcResponse<"brain:get">>> => invokeIpc("brain:get", request),

    list: (
      request: IpcRequest<"brain:list">,
    ): Promise<IpcResult<IpcResponse<"brain:list">>> => invokeIpc("brain:list", request),

    update: (
      request: IpcRequest<"brain:update">,
    ): Promise<IpcResult<IpcResponse<"brain:update">>> => invokeIpc("brain:update", request),

    supersede: (
      request: IpcRequest<"brain:supersede">,
    ): Promise<IpcResult<IpcResponse<"brain:supersede">>> => invokeIpc("brain:supersede", request),

    deprecate: (
      request: IpcRequest<"brain:deprecate">,
    ): Promise<IpcResult<IpcResponse<"brain:deprecate">>> => invokeIpc("brain:deprecate", request),

    checkContradictions: (
      request: IpcRequest<"brain:checkContradictions">,
    ): Promise<IpcResult<IpcResponse<"brain:checkContradictions">>> =>
      invokeIpc("brain:checkContradictions", request),
  },

  provenance: {
    record: (
      request: IpcRequest<"provenance:record">,
    ): Promise<IpcResult<IpcResponse<"provenance:record">>> => invokeIpc("provenance:record", request),

    query: (
      request: IpcRequest<"provenance:query">,
    ): Promise<IpcResult<IpcResponse<"provenance:query">>> => invokeIpc("provenance:query", request),

    getFileHistory: (
      request: IpcRequest<"provenance:getFileHistory">,
    ): Promise<IpcResult<IpcResponse<"provenance:getFileHistory">>> =>
      invokeIpc("provenance:getFileHistory", request),

    getByCommit: (
      request: IpcRequest<"provenance:getByCommit">,
    ): Promise<IpcResult<IpcResponse<"provenance:getByCommit">>> =>
      invokeIpc("provenance:getByCommit", request),

    getStats: (
      request: IpcRequest<"provenance:getStats">,
    ): Promise<IpcResult<IpcResponse<"provenance:getStats">>> =>
      invokeIpc("provenance:getStats", request),
  },

  issues: {
    listConnections: (
      request?: IpcRequest<"issue:listConnections">,
    ): Promise<IpcResult<IpcResponse<"issue:listConnections">>> =>
      invokeIpc("issue:listConnections", request),

    connect: (
      request: IpcRequest<"issue:connect">,
    ): Promise<IpcResult<IpcResponse<"issue:connect">>> =>
      invokeIpc("issue:connect", request),

    disconnect: (
      request: IpcRequest<"issue:disconnect">,
    ): Promise<IpcResult<IpcResponse<"issue:disconnect">>> =>
      invokeIpc("issue:disconnect", request),

    testConnection: (
      request: IpcRequest<"issue:testConnection">,
    ): Promise<IpcResult<IpcResponse<"issue:testConnection">>> =>
      invokeIpc("issue:testConnection", request),

    listProjects: (
      request: IpcRequest<"issue:listProjects">,
    ): Promise<IpcResult<IpcResponse<"issue:listProjects">>> =>
      invokeIpc("issue:listProjects", request),

    searchIssues: (
      request: IpcRequest<"issue:searchIssues">,
    ): Promise<IpcResult<IpcResponse<"issue:searchIssues">>> =>
      invokeIpc("issue:searchIssues", request),

    importTask: (
      request: IpcRequest<"issue:importTask">,
    ): Promise<IpcResult<IpcResponse<"issue:importTask">>> =>
      invokeIpc("issue:importTask", request),

    listTasks: (
      request: IpcRequest<"issue:listTasks">,
    ): Promise<IpcResult<IpcResponse<"issue:listTasks">>> =>
      invokeIpc("issue:listTasks", request),

    updateTask: (
      request: IpcRequest<"issue:updateTask">,
    ): Promise<IpcResult<IpcResponse<"issue:updateTask">>> =>
      invokeIpc("issue:updateTask", request),

    syncStatus: (
      request: IpcRequest<"issue:syncStatus">,
    ): Promise<IpcResult<IpcResponse<"issue:syncStatus">>> =>
      invokeIpc("issue:syncStatus", request),
  },

  ci: {
    listRuns: (
      request: IpcRequest<"ci:listRuns">,
    ): Promise<IpcResult<IpcResponse<"ci:listRuns">>> =>
      invokeIpc("ci:listRuns", request),

    getRun: (
      request: IpcRequest<"ci:getRun">,
    ): Promise<IpcResult<IpcResponse<"ci:getRun">>> =>
      invokeIpc("ci:getRun", request),

    trigger: (
      request: IpcRequest<"ci:trigger">,
    ): Promise<IpcResult<IpcResponse<"ci:trigger">>> =>
      invokeIpc("ci:trigger", request),

    cancel: (
      request: IpcRequest<"ci:cancel">,
    ): Promise<IpcResult<IpcResponse<"ci:cancel">>> =>
      invokeIpc("ci:cancel", request),

    getJobLogs: (
      request: IpcRequest<"ci:getJobLogs">,
    ): Promise<IpcResult<IpcResponse<"ci:getJobLogs">>> =>
      invokeIpc("ci:getJobLogs", request),

    mapToVerification: (
      request: IpcRequest<"ci:mapToVerification">,
    ): Promise<IpcResult<IpcResponse<"ci:mapToVerification">>> =>
      invokeIpc("ci:mapToVerification", request),
  },

  observability: {
    listConnections: (
      request: IpcRequest<"observability:listConnections">,
    ): Promise<IpcResult<IpcResponse<"observability:listConnections">>> =>
      invokeIpc("observability:listConnections", request),

    connectAccount: (
      request: IpcRequest<"observability:connectAccount">,
    ): Promise<IpcResult<IpcResponse<"observability:connectAccount">>> =>
      invokeIpc("observability:connectAccount", request),

    disconnectAccount: (
      request: IpcRequest<"observability:disconnectAccount">,
    ): Promise<IpcResult<IpcResponse<"observability:disconnectAccount">>> =>
      invokeIpc("observability:disconnectAccount", request),

    testConnection: (
      request: IpcRequest<"observability:testConnection">,
    ): Promise<IpcResult<IpcResponse<"observability:testConnection">>> =>
      invokeIpc("observability:testConnection", request),

    listIncidents: (
      request: IpcRequest<"observability:listIncidents">,
    ): Promise<IpcResult<IpcResponse<"observability:listIncidents">>> =>
      invokeIpc("observability:listIncidents", request),

    getIncident: (
      request: IpcRequest<"observability:getIncident">,
    ): Promise<IpcResult<IpcResponse<"observability:getIncident">>> =>
      invokeIpc("observability:getIncident", request),

    updateIncidentStatus: (
      request: IpcRequest<"observability:updateIncidentStatus">,
    ): Promise<IpcResult<IpcResponse<"observability:updateIncidentStatus">>> =>
      invokeIpc("observability:updateIncidentStatus", request),

    importIncidentToTask: (
      request: IpcRequest<"observability:importIncidentToTask">,
    ): Promise<IpcResult<IpcResponse<"observability:importIncidentToTask">>> =>
      invokeIpc("observability:importIncidentToTask", request),
  },

  communication: {
    listChannels: (
      request: IpcRequest<"communication:listChannels">,
    ): Promise<IpcResult<IpcResponse<"communication:listChannels">>> =>
      invokeIpc("communication:listChannels", request),

    createChannel: (
      request: IpcRequest<"communication:createChannel">,
    ): Promise<IpcResult<IpcResponse<"communication:createChannel">>> =>
      invokeIpc("communication:createChannel", request),

    updateChannel: (
      request: IpcRequest<"communication:updateChannel">,
    ): Promise<IpcResult<IpcResponse<"communication:updateChannel">>> =>
      invokeIpc("communication:updateChannel", request),

    deleteChannel: (
      request: IpcRequest<"communication:deleteChannel">,
    ): Promise<IpcResult<IpcResponse<"communication:deleteChannel">>> =>
      invokeIpc("communication:deleteChannel", request),

    testChannel: (
      request: IpcRequest<"communication:testChannel">,
    ): Promise<IpcResult<IpcResponse<"communication:testChannel">>> =>
      invokeIpc("communication:testChannel", request),

    dispatchNotification: (
      request: IpcRequest<"communication:dispatchNotification">,
    ): Promise<IpcResult<IpcResponse<"communication:dispatchNotification">>> =>
      invokeIpc("communication:dispatchNotification", request),

    listDispatches: (
      request: IpcRequest<"communication:listDispatches">,
    ): Promise<IpcResult<IpcResponse<"communication:listDispatches">>> =>
      invokeIpc("communication:listDispatches", request),
  },

  deployment: {
    listConnections: (
      request: IpcRequest<"deployment:listConnections">,
    ): Promise<IpcResult<IpcResponse<"deployment:listConnections">>> =>
      invokeIpc("deployment:listConnections", request),

    connectAccount: (
      request: IpcRequest<"deployment:connectAccount">,
    ): Promise<IpcResult<IpcResponse<"deployment:connectAccount">>> =>
      invokeIpc("deployment:connectAccount", request),

    disconnectAccount: (
      request: IpcRequest<"deployment:disconnectAccount">,
    ): Promise<IpcResult<IpcResponse<"deployment:disconnectAccount">>> =>
      invokeIpc("deployment:disconnectAccount", request),

    testConnection: (
      request: IpcRequest<"deployment:testConnection">,
    ): Promise<IpcResult<IpcResponse<"deployment:testConnection">>> =>
      invokeIpc("deployment:testConnection", request),

    listDeployments: (
      request: IpcRequest<"deployment:listDeployments">,
    ): Promise<IpcResult<IpcResponse<"deployment:listDeployments">>> =>
      invokeIpc("deployment:listDeployments", request),

    getDeployment: (
      request: IpcRequest<"deployment:getDeployment">,
    ): Promise<IpcResult<IpcResponse<"deployment:getDeployment">>> =>
      invokeIpc("deployment:getDeployment", request),

    createDeployment: (
      request: IpcRequest<"deployment:createDeployment">,
    ): Promise<IpcResult<IpcResponse<"deployment:createDeployment">>> =>
      invokeIpc("deployment:createDeployment", request),

    approveProductionDeployment: (
      request: IpcRequest<"deployment:approveProductionDeployment">,
    ): Promise<IpcResult<IpcResponse<"deployment:approveProductionDeployment">>> =>
      invokeIpc("deployment:approveProductionDeployment", request),

    rollback: (
      request: IpcRequest<"deployment:rollback">,
    ): Promise<IpcResult<IpcResponse<"deployment:rollback">>> =>
      invokeIpc("deployment:rollback", request),

    listAuditLogs: (
      request: IpcRequest<"deployment:listAuditLogs">,
    ): Promise<IpcResult<IpcResponse<"deployment:listAuditLogs">>> =>
      invokeIpc("deployment:listAuditLogs", request),
  },

  mcp: {
    listServers: (
      request: IpcRequest<"mcp:listServers">,
    ): Promise<IpcResult<IpcResponse<"mcp:listServers">>> =>
      invokeIpc("mcp:listServers", request),

    getServer: (
      request: IpcRequest<"mcp:getServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:getServer">>> =>
      invokeIpc("mcp:getServer", request),

    registerServer: (
      request: IpcRequest<"mcp:registerServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:registerServer">>> =>
      invokeIpc("mcp:registerServer", request),

    unregisterServer: (
      request: IpcRequest<"mcp:unregisterServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:unregisterServer">>> =>
      invokeIpc("mcp:unregisterServer", request),

    startServer: (
      request: IpcRequest<"mcp:startServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:startServer">>> =>
      invokeIpc("mcp:startServer", request),

    stopServer: (
      request: IpcRequest<"mcp:stopServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:stopServer">>> =>
      invokeIpc("mcp:stopServer", request),

    getManifest: (
      request: IpcRequest<"mcp:getManifest">,
    ): Promise<IpcResult<IpcResponse<"mcp:getManifest">>> =>
      invokeIpc("mcp:getManifest", request),

    updateToolStatus: (
      request: IpcRequest<"mcp:updateToolStatus">,
    ): Promise<IpcResult<IpcResponse<"mcp:updateToolStatus">>> =>
      invokeIpc("mcp:updateToolStatus", request),

    evaluatePermission: (
      request: IpcRequest<"mcp:evaluatePermission">,
    ): Promise<IpcResult<IpcResponse<"mcp:evaluatePermission">>> =>
      invokeIpc("mcp:evaluatePermission", request),

    invokeTool: (
      request: IpcRequest<"mcp:invokeTool">,
    ): Promise<IpcResult<IpcResponse<"mcp:invokeTool">>> =>
      invokeIpc("mcp:invokeTool", request),

    listAuditLogs: (
      request: IpcRequest<"mcp:listAuditLogs">,
    ): Promise<IpcResult<IpcResponse<"mcp:listAuditLogs">>> =>
      invokeIpc("mcp:listAuditLogs", request),

    checkHealth: (
      request: IpcRequest<"mcp:checkHealth">,
    ): Promise<IpcResult<IpcResponse<"mcp:checkHealth">>> =>
      invokeIpc("mcp:checkHealth", request),

    revokeServer: (
      request: IpcRequest<"mcp:revokeServer">,
    ): Promise<IpcResult<IpcResponse<"mcp:revokeServer">>> =>
      invokeIpc("mcp:revokeServer", request),
  },

  remoteAgent: {
    listRunners: (
      request: IpcRequest<"remoteAgent:listRunners">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:listRunners">>> =>
      invokeIpc("remoteAgent:listRunners", request),

    getRunner: (
      request: IpcRequest<"remoteAgent:getRunner">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:getRunner">>> =>
      invokeIpc("remoteAgent:getRunner", request),

    registerRunner: (
      request: IpcRequest<"remoteAgent:registerRunner">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:registerRunner">>> =>
      invokeIpc("remoteAgent:registerRunner", request),

    unregisterRunner: (
      request: IpcRequest<"remoteAgent:unregisterRunner">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:unregisterRunner">>> =>
      invokeIpc("remoteAgent:unregisterRunner", request),

    heartbeat: (
      request: IpcRequest<"remoteAgent:heartbeat">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:heartbeat">>> =>
      invokeIpc("remoteAgent:heartbeat", request),

    assignRun: (
      request: IpcRequest<"remoteAgent:assignRun">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:assignRun">>> =>
      invokeIpc("remoteAgent:assignRun", request),

    grantLease: (
      request: IpcRequest<"remoteAgent:grantLease">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:grantLease">>> =>
      invokeIpc("remoteAgent:grantLease", request),

    validateLease: (
      request: IpcRequest<"remoteAgent:validateLease">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:validateLease">>> =>
      invokeIpc("remoteAgent:validateLease", request),

    reconcileResult: (
      request: IpcRequest<"remoteAgent:reconcileResult">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:reconcileResult">>> =>
      invokeIpc("remoteAgent:reconcileResult", request),

    drainRunner: (
      request: IpcRequest<"remoteAgent:drainRunner">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:drainRunner">>> =>
      invokeIpc("remoteAgent:drainRunner", request),

    listLeases: (
      request: IpcRequest<"remoteAgent:listLeases">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:listLeases">>> =>
      invokeIpc("remoteAgent:listLeases", request),

    revokeLease: (
      request: IpcRequest<"remoteAgent:revokeLease">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:revokeLease">>> =>
      invokeIpc("remoteAgent:revokeLease", request),

    listExecutionResults: (
      request: IpcRequest<"remoteAgent:listExecutionResults">,
    ): Promise<IpcResult<IpcResponse<"remoteAgent:listExecutionResults">>> =>
      invokeIpc("remoteAgent:listExecutionResults", request),
  },

  execution: {
    evaluatePlacement: (
      request: IpcRequest<"execution:evaluatePlacement">,
    ): Promise<IpcResult<IpcResponse<"execution:evaluatePlacement">>> =>
      invokeIpc("execution:evaluatePlacement", request),

    getPlacementDecision: (
      request: IpcRequest<"execution:getPlacementDecision">,
    ): Promise<IpcResult<IpcResponse<"execution:getPlacementDecision">>> =>
      invokeIpc("execution:getPlacementDecision", request),

    listPlacementHistory: (
      request: IpcRequest<"execution:listPlacementHistory"> = {},
    ): Promise<IpcResult<IpcResponse<"execution:listPlacementHistory">>> =>
      invokeIpc("execution:listPlacementHistory", request),

    getPolicy: (
      request: IpcRequest<"execution:getPolicy">,
    ): Promise<IpcResult<IpcResponse<"execution:getPolicy">>> =>
      invokeIpc("execution:getPolicy", request),

    updatePolicy: (
      request: IpcRequest<"execution:updatePolicy">,
    ): Promise<IpcResult<IpcResponse<"execution:updatePolicy">>> =>
      invokeIpc("execution:updatePolicy", request),

    executeWithPlacement: (
      request: IpcRequest<"execution:executeWithPlacement">,
    ): Promise<IpcResult<IpcResponse<"execution:executeWithPlacement">>> =>
      invokeIpc("execution:executeWithPlacement", request),
  },

  resource: {
    getRunUsage: (
      request: IpcRequest<"resource:getRunUsage">,
    ): Promise<IpcResult<IpcResponse<"resource:getRunUsage">>> =>
      invokeIpc("resource:getRunUsage", request),

    setBudget: (
      request: IpcRequest<"resource:setBudget">,
    ): Promise<IpcResult<IpcResponse<"resource:setBudget">>> =>
      invokeIpc("resource:setBudget", request),

    getBudget: (
      request: IpcRequest<"resource:getBudget">,
    ): Promise<IpcResult<IpcResponse<"resource:getBudget">>> =>
      invokeIpc("resource:getBudget", request),

    getQueueStatus: (
      request: IpcRequest<"resource:getQueueStatus"> = {},
    ): Promise<IpcResult<IpcResponse<"resource:getQueueStatus">>> =>
      invokeIpc("resource:getQueueStatus", request),

    enqueueRun: (
      request: IpcRequest<"resource:enqueueRun">,
    ): Promise<IpcResult<IpcResponse<"resource:enqueueRun">>> =>
      invokeIpc("resource:enqueueRun", request),

    cancelQueuedRun: (
      request: IpcRequest<"resource:cancelQueuedRun">,
    ): Promise<IpcResult<IpcResponse<"resource:cancelQueuedRun">>> =>
      invokeIpc("resource:cancelQueuedRun", request),

    listViolations: (
      request: IpcRequest<"resource:listViolations"> = {},
    ): Promise<IpcResult<IpcResponse<"resource:listViolations">>> =>
      invokeIpc("resource:listViolations", request),
  },

  recovery: {
    listCheckpoints: (
      request: IpcRequest<"recovery:listCheckpoints">,
    ): Promise<IpcResult<IpcResponse<"recovery:listCheckpoints">>> =>
      invokeIpc("recovery:listCheckpoints", request),

    createCheckpoint: (
      request: IpcRequest<"recovery:createCheckpoint">,
    ): Promise<IpcResult<IpcResponse<"recovery:createCheckpoint">>> =>
      invokeIpc("recovery:createCheckpoint", request),

    resumeFromCheckpoint: (
      request: IpcRequest<"recovery:resumeFromCheckpoint">,
    ): Promise<IpcResult<IpcResponse<"recovery:resumeFromCheckpoint">>> =>
      invokeIpc("recovery:resumeFromCheckpoint", request),

    resumeInterruptedRun: (
      request: IpcRequest<"recovery:resumeInterruptedRun">,
    ): Promise<IpcResult<IpcResponse<"recovery:resumeInterruptedRun">>> =>
      invokeIpc("recovery:resumeInterruptedRun", request),

    listOrphanProcesses: (
      request: IpcRequest<"recovery:listOrphanProcesses"> = {},
    ): Promise<IpcResult<IpcResponse<"recovery:listOrphanProcesses">>> =>
      invokeIpc("recovery:listOrphanProcesses", request),

    reapOrphans: (
      request: IpcRequest<"recovery:reapOrphans"> = {},
    ): Promise<IpcResult<IpcResponse<"recovery:reapOrphans">>> =>
      invokeIpc("recovery:reapOrphans", request),

    getStatus: (
      request: IpcRequest<"recovery:getStatus"> = {},
    ): Promise<IpcResult<IpcResponse<"recovery:getStatus">>> =>
      invokeIpc("recovery:getStatus", request),
  },

  offline: {
    getStatus: (
      request: IpcRequest<"offline:getStatus"> = {},
    ): Promise<IpcResult<IpcResponse<"offline:getStatus">>> =>
      invokeIpc("offline:getStatus", request),

    setSimulatedStatus: (
      request: IpcRequest<"offline:setSimulatedStatus">,
    ): Promise<IpcResult<IpcResponse<"offline:setSimulatedStatus">>> =>
      invokeIpc("offline:setSimulatedStatus", request),

    listMutations: (
      request: IpcRequest<"offline:listMutations"> = {},
    ): Promise<IpcResult<IpcResponse<"offline:listMutations">>> =>
      invokeIpc("offline:listMutations", request),

    queueMutation: (
      request: IpcRequest<"offline:queueMutation">,
    ): Promise<IpcResult<IpcResponse<"offline:queueMutation">>> =>
      invokeIpc("offline:queueMutation", request),

    retryMutation: (
      request: IpcRequest<"offline:retryMutation">,
    ): Promise<IpcResult<IpcResponse<"offline:retryMutation">>> =>
      invokeIpc("offline:retryMutation", request),

    discardMutation: (
      request: IpcRequest<"offline:discardMutation">,
    ): Promise<IpcResult<IpcResponse<"offline:discardMutation">>> =>
      invokeIpc("offline:discardMutation", request),

    triggerSync: (
      request: IpcRequest<"offline:triggerSync"> = {},
    ): Promise<IpcResult<IpcResponse<"offline:triggerSync">>> =>
      invokeIpc("offline:triggerSync", request),
  },

  security: {
    getPrivacySettings: (
      request: IpcRequest<"security:getPrivacySettings"> = {},
    ): Promise<IpcResult<IpcResponse<"security:getPrivacySettings">>> =>
      invokeIpc("security:getPrivacySettings", request),

    updatePrivacySettings: (
      request: IpcRequest<"security:updatePrivacySettings">,
    ): Promise<IpcResult<IpcResponse<"security:updatePrivacySettings">>> =>
      invokeIpc("security:updatePrivacySettings", request),

    detectSecrets: (
      request: IpcRequest<"security:detectSecrets">,
    ): Promise<IpcResult<IpcResponse<"security:detectSecrets">>> =>
      invokeIpc("security:detectSecrets", request),

    filterEnvironment: (
      request: IpcRequest<"security:filterEnvironment">,
    ): Promise<IpcResult<IpcResponse<"security:filterEnvironment">>> =>
      invokeIpc("security:filterEnvironment", request),

    listCredentialKeys: (
      request: IpcRequest<"security:listCredentialKeys"> = {},
    ): Promise<IpcResult<IpcResponse<"security:listCredentialKeys">>> =>
      invokeIpc("security:listCredentialKeys", request),

    setCredential: (
      request: IpcRequest<"security:setCredential">,
    ): Promise<IpcResult<IpcResponse<"security:setCredential">>> =>
      invokeIpc("security:setCredential", request),

    deleteCredential: (
      request: IpcRequest<"security:deleteCredential">,
    ): Promise<IpcResult<IpcResponse<"security:deleteCredential">>> =>
      invokeIpc("security:deleteCredential", request),

    runAuditSuite: (
      request: IpcRequest<"security:runAuditSuite"> = {},
    ): Promise<IpcResult<IpcResponse<"security:runAuditSuite">>> =>
      invokeIpc("security:runAuditSuite", request),
  },

  audit: {
    listEvents: (
      request: IpcRequest<"audit:listEvents">,
    ): Promise<IpcResult<IpcResponse<"audit:listEvents">>> =>
      invokeIpc("audit:listEvents", request),

    getEvent: (
      request: IpcRequest<"audit:getEvent">,
    ): Promise<IpcResult<IpcResponse<"audit:getEvent">>> =>
      invokeIpc("audit:getEvent", request),

    exportEvents: (
      request: IpcRequest<"audit:exportEvents">,
    ): Promise<IpcResult<IpcResponse<"audit:exportEvents">>> =>
      invokeIpc("audit:exportEvents", request),

    verifyChain: (
      request: IpcRequest<"audit:verifyChain">,
    ): Promise<IpcResult<IpcResponse<"audit:verifyChain">>> =>
      invokeIpc("audit:verifyChain", request),
  },

  telemetry: {
    listTraces: (
      request: IpcRequest<"telemetry:listTraces">,
    ): Promise<IpcResult<IpcResponse<"telemetry:listTraces">>> =>
      invokeIpc("telemetry:listTraces", request),

    getTrace: (
      request: IpcRequest<"telemetry:getTrace">,
    ): Promise<IpcResult<IpcResponse<"telemetry:getTrace">>> =>
      invokeIpc("telemetry:getTrace", request),

    getMetricsSummary: (
      request: IpcRequest<"telemetry:getMetricsSummary"> = {},
    ): Promise<IpcResult<IpcResponse<"telemetry:getMetricsSummary">>> =>
      invokeIpc("telemetry:getMetricsSummary", request),

    exportTraces: (
      request: IpcRequest<"telemetry:exportTraces">,
    ): Promise<IpcResult<IpcResponse<"telemetry:exportTraces">>> =>
      invokeIpc("telemetry:exportTraces", request),
  },

  performance: {
    runBenchmarks: (
      request: IpcRequest<"performance:runBenchmarks"> = {},
    ): Promise<IpcResult<IpcResponse<"performance:runBenchmarks">>> =>
      invokeIpc("performance:runBenchmarks", request),

    getLatestReport: (
      request: IpcRequest<"performance:getLatestReport"> = {},
    ): Promise<IpcResult<IpcResponse<"performance:getLatestReport">>> =>
      invokeIpc("performance:getLatestReport", request),
  },

  events: {
    /**
     * Subscribes to deep-link events forwarded from the main process.
     * The payload is re-validated here (the boundary is still untrusted
     * even though it originates from our own main process) and silently
     * dropped if it doesn't match — returns an unsubscribe function.
     */
    onDeepLink: (callback: (payload: IpcEventPayload<"deepLink:received">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["deepLink:received"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      // A link that launched the app cold is held by the backend until something listens:
      // once subscribed, collect it (this also tells the backend to emit later links live).
      return listenIpc("deepLink:received", listener, () => {
        void invokeIpc<IpcResponse<"deepLink:takePending">>("deepLink:takePending").then((result) => {
          if (result.ok && result.data.route) listener(result.data.route);
        });
      });
    },

    /** Subscribes to normalized filesystem change events for the open workspace. */
    onWorkspaceFileChanged: (
      callback: (payload: IpcEventPayload<"workspace:fileChanged">) => void,
    ): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["workspace:fileChanged"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("workspace:fileChanged", listener);
    },

    /** Subscribes to terminal output data. */
    onTerminalData: (
      callback: (payload: IpcEventPayload<"terminal:data">) => void,
    ): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["terminal:data"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("terminal:data", listener);
    },

    /** Subscribes to terminal process exit events. */
    onTerminalExit: (
      callback: (payload: IpcEventPayload<"terminal:exit">) => void,
    ): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["terminal:exit"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("terminal:exit", listener);
    },

    /** Subscribes to agent execution events. */
    onAgentEvent: (
      callback: (payload: IpcEventPayload<"agent:event">) => void,
    ): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["agent:event"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("agent:event", listener);
    },

    /** Subscribes to verification status changes. */
    onVerificationStatusChanged: (
      callback: (payload: IpcEventPayload<"verification:statusChanged">) => void,
    ): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["verification:statusChanged"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("verification:statusChanged", listener);
    },

    /** Remote edits for an open collaborative document (TASK-COLLAB-008/009). */
    onCollabRemote: (callback: (payload: IpcEventPayload<"collab:remote">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["collab:remote"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("collab:remote", listener);
    },

    /** Live/offline and edit-permission changes for collaborative documents. */
    onCollabStatus: (callback: (payload: IpcEventPayload<"collab:status">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["collab:status"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("collab:status", listener);
    },

    /** Subscribes to teammate presence for shared projects (TASK-PRESENCE-008). */
    onCloudPresence: (callback: (payload: IpcEventPayload<"cloud:presence">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["cloud:presence"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("cloud:presence", listener);
    },

    /** Subscribes to the realtime connection status (live / connecting / disconnected). */
    onCloudRealtimeStatus: (callback: (payload: IpcEventPayload<"cloud:realtimeStatus">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["cloud:realtimeStatus"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("cloud:realtimeStatus", listener);
    },

    /** Subscribes to shared-project changes (sync, task updates, conflicts). */
    onCloudChanged: (callback: (payload: IpcEventPayload<"cloud:changed">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["cloud:changed"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("cloud:changed", listener);
    },

    /** Subscribes to team coordination changes (agents, runs, claims, dependencies) of shared projects. */
    onTeamChanged: (callback: (payload: IpcEventPayload<"team:changed">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["team:changed"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("team:changed", listener);
    },

    /** A teammate wrote in a shared project's team chat (only the project id). */
    onTeamChatChanged: (callback: (payload: IpcEventPayload<"team:chatChanged">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["team:chatChanged"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("team:chatChanged", listener);
    },

    /** Progress of sharing this folder's project files, or of copying a teammate's. */
    onSnapshotProgress: (callback: (payload: IpcEventPayload<"team:snapshotProgress">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["team:snapshotProgress"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("team:snapshotProgress", listener);
    },

    /** Subscribes to account/sign-in state changes (TASK-AUTH-001..007). */
    onAuthStateChanged: (callback: (payload: IpcEventPayload<"auth:stateChanged">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["auth:stateChanged"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("auth:stateChanged", listener);
    },

    /** Subscribes to auto-update state changes (docs/deployment.md #95-#101). */
    onUpdateStateChanged: (callback: (payload: IpcEventPayload<"update:stateChanged">) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        const parsed = ipcEvents["update:stateChanged"].payload.safeParse(rawPayload);
        if (parsed.success) callback(parsed.data);
      };
      return listenIpc("update:stateChanged", listener);
    },

    /** Subscribes to Windows power resume events (TASK-WIN-006). */
    onPowerResume: (callback: (payload: { resumedAt: number }) => void): (() => void) => {
      const listener = (rawPayload: unknown): void => {
        callback(rawPayload as { resumedAt: number });
      };
      return listenIpc("system:powerResume", listener);
    },
  },
};

export type ConfluxApi = typeof api;

/** Installs the bridge before React renders. Frozen so page code cannot swap methods. */
export function installConfluxBridge(): void {
  Object.defineProperty(window, "conflux", { value: Object.freeze(api), writable: false, configurable: false });
}
