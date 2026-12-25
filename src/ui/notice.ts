import { Notice, Platform } from "obsidian";

/** A button on a notice. The notice closes before `run` is called. */
export interface NoticeAction { label: string; run: () => void }

/** Obsidian's own notice buttons (named in the 1.16 API notes, but missing from the published typings). */
interface ButtonNotice { addButton(label: string, run: () => void): unknown }
const hasButtons = (notice: object): notice is ButtonNotice => "addButton" in notice;

/**
 * Show a notice that offers buttons.
 *
 * Obsidian 1.16 draws a notice natively on a phone only when it is plain text with its own buttons. A notice with
 * elements of our own stays in the page, where the note covers it while a side panel is open. So: no buttons, plain
 * text everywhere; on a phone whose Obsidian has notice buttons, plain text plus those; otherwise our own row.
 */
export function noticeWithActions(text: string, actions: NoticeAction[], duration: number): Notice {
  if (actions.length === 0) return new Notice(text, duration);
  const proto: object = Notice.prototype;
  if (Platform.isPhone && hasButtons(proto)) {
    const notice = new Notice(text, duration);
    for (const action of actions) proto.addButton.call(notice, action.label, () => { notice.hide(); action.run(); });
    return notice;
  }
  const notice = new Notice("", duration);
  notice.messageEl.createDiv({ text });
  const row = notice.messageEl.createDiv({ cls: "cci-notice-actions" });
  for (const action of actions) {
    row.createEl("button", { text: action.label }).addEventListener("click", () => { notice.hide(); action.run(); });
  }
  return notice;
}
