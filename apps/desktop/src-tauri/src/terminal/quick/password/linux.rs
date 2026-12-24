use super::{Frame, Result, UNAVAILABLE, Zeroizing};
use gtk::{Align, Entry, Overlay, prelude::*};
use tauri::WebviewWindow;

pub struct Control {
    overlay: Overlay,
    input: Entry,
}

impl Control {
    pub fn new(window: &WebviewWindow, value: &str) -> Result<Self> {
        let parent = window.default_vbox().map_err(|_| UNAVAILABLE)?;
        let child = parent.children().pop().ok_or(UNAVAILABLE)?;
        // Wrap WebKit once. Replacing the webview or a top-level window would
        // interrupt live terminals and break focus on Wayland.
        let overlay = if let Some(layer) = child.downcast_ref::<Overlay>() {
            layer.clone()
        } else {
            let layer = Overlay::new();
            parent.remove(&child);
            layer.add(&child);
            parent.pack_start(&layer, true, true, 0);
            layer.show();
            layer
        };
        let input = Entry::new();
        input.set_visibility(false);
        input.set_input_purpose(gtk::InputPurpose::Password);
        input.set_input_hints(gtk::InputHints::NO_SPELLCHECK | gtk::InputHints::NO_EMOJI);
        input.set_placeholder_text(Some("输入或粘贴 SSH 密码"));
        input.set_text(value);
        input.set_width_chars(1);
        input.set_halign(Align::Start);
        input.set_valign(Align::Start);
        input.set_no_show_all(true);
        let css = gtk::CssProvider::new();
        css.load_from_data(b"entry { background: #12141b; color: #ebedf6; caret-color: #ebedf6; border: 0; box-shadow: none; min-height: 0; min-width: 0; padding: 0 7px; }")
            .map_err(|_| UNAVAILABLE)?;
        input
            .style_context()
            .add_provider(&css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
        overlay.add_overlay(&input);
        Ok(Self { overlay, input })
    }

    pub fn mask(&mut self) {
        self.input.set_visibility(false);
    }

    pub fn value(&self) -> Result<Zeroizing<String>> {
        Ok(Zeroizing::new(self.input.text().to_string()))
    }

    pub fn place(&mut self, frame: Option<Frame>, reveal: bool, focus: bool) -> Result<()> {
        self.input.set_visibility(reveal);
        if let Some(f) = frame {
            let scale = self.overlay.scale_factor().max(1);
            self.input.set_margin_start(f.x as i32 / scale);
            self.input.set_margin_top(f.y as i32 / scale);
            self.input
                .set_size_request(f.width as i32 / scale, f.height as i32 / scale);
            self.input.show();
            if focus {
                self.input.grab_focus();
            }
        } else {
            self.input.hide();
        }
        Ok(())
    }
}

impl Drop for Control {
    fn drop(&mut self) {
        self.input.set_text("");
        if self.input.parent().is_some() {
            self.overlay.remove(&self.input);
        }
    }
}
