/**
 * Easy-mode default names, mirrored from the web UI's
 * mobius/frontend/src/services/easy-mode-defaults.ts — keep both in sync.
 * The TUI ships as a standalone npm package and cannot import frontend code.
 */
export const EASY_DEFAULT_PROJECT_NAME = '快捷任务'
export const EASY_DEFAULT_ISSUE_TITLE = '日常会话'

/**
 * Picker labels: both rows enter the easy default, so they name it. The earlier
 * "不使用任何项目" wording read as "no project at all" while a project (and an
 * issue) are always used, and the row's description came from the project record,
 * which the desktop welcome page had filled with "一个新项目".
 * Icons carry a trailing space: emoji glyphs fill their two cells edge-to-edge,
 * so an unspaced `📁name` reads as glued together in most terminal fonts.
 */
export const EASY_PROJECT_LABEL = `🕊️ 默认项目「${EASY_DEFAULT_PROJECT_NAME}」`
export const EASY_ISSUE_LABEL = `🕊️ 默认任务「${EASY_DEFAULT_ISSUE_TITLE}」`
/** Row descriptions for the two default rows; the project/issue record's own description is never shown there. */
export const EASY_DEFAULT_ENTER_DESC = '不选时直接进入'
export const EASY_DEFAULT_CREATE_DESC = '一键创建并进入'
export const CREATE_ITEM_ICON = '🚀 '
export const PROJECT_ITEM_ICON = '📁 '
export const ISSUE_ITEM_ICON = '💡 '
