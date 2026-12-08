import { View } from "gpui-kit";
import { v_flex } from "gpui-base";

/** Draws the chat's live reply as far as it has been typed. */
export class LiveReply extends View {
  init(props) {
    this.chat = props.chat;
  }

  render() {
    const chat = this.chat;
    const text = chat.liveShown ? chat.typedLive(chat.stream) : null;
    if (!text) return v_flex();
    if (!chat.seek && chat.liveEnd != null && (chat.stick || (chat.off <= 1 && !chat.scrolledWithin(300)))) {
      chat.chatScroll.scroll_to_item(chat.liveEnd);
      chat.stick = false;
      chat.off = 0;
      chat.scrollState = `false/false/${chat.pinVisible()}`;
    }
    return chat.reply({ kind: "assistant", text, key: `streaming-${chat.streamN}` }, chat.liveTheme);
  }
}

/** The live reply's row in the chat: its menu stays the chat's, its text is the view's. */
export function liveRow(chat) {
  return v_flex().id(`row-streaming-${chat.streamN}`).w_full().pb(10)
    .on_mouse_down("right", (ev, cx) => chat.openMenu(ev, { kind: "assistant", text: chat.typedLive(chat.stream) }, cx))
    .child(chat.liveView);
}
