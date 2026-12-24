use super::{Frame, Result, UNAVAILABLE, Zeroizing};
use objc2::{MainThreadMarker, rc::Retained};
use objc2_app_kit::{NSApplication, NSSecureTextField, NSTextField, NSView, NSWindow};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use tauri::WebviewWindow;

pub struct Control {
    parent: Retained<NSView>,
    window: Retained<NSWindow>,
    secure: Retained<NSSecureTextField>,
    plain: Retained<NSTextField>,
    revealed: bool,
}

impl Control {
    pub fn new(window: &WebviewWindow, value: &str) -> Result<Self> {
        let mtm = MainThreadMarker::new().ok_or(UNAVAILABLE)?;
        let handle = window.ns_window().map_err(|_| UNAVAILABLE)?;
        let windows = NSApplication::sharedApplication(mtm).windows();
        let window = (0..windows.count())
            .map(|i| windows.objectAtIndex(i))
            .find(|w| Retained::as_ptr(w).cast_mut().cast() == handle)
            .ok_or(UNAVAILABLE)?;
        let parent = window.contentView().ok_or(UNAVAILABLE)?;
        let secure = NSSecureTextField::new(mtm);
        let plain = NSTextField::new(mtm);
        for field in [&*plain, &*secure as &NSTextField] {
            field.setHidden(true);
            field.setEditable(true);
            field.setSelectable(true);
            field.setBordered(false);
            field.setBezeled(false);
            field.setDrawsBackground(false);
            field.setUsesSingleLineMode(true);
            field.setAutomaticTextCompletionEnabled(false);
            field.setPlaceholderString(Some(&NSString::from_str("输入或粘贴 SSH 密码")));
            parent.addSubview(field);
        }
        secure.setStringValue(&NSString::from_str(value));
        Ok(Self {
            parent,
            window,
            secure,
            plain,
            revealed: false,
        })
    }

    fn current(&self) -> &NSTextField {
        if self.revealed {
            &self.plain
        } else {
            &self.secure
        }
    }

    // AppKit keeps in-progress keystrokes in the field editor until focus changes.
    fn text(&self) -> Retained<NSString> {
        let field = self.current();
        field
            .currentEditor()
            .map_or_else(|| field.stringValue(), |editor| editor.string())
    }

    pub fn value(&self) -> Result<Zeroizing<String>> {
        Ok(Zeroizing::new(self.text().to_string()))
    }

    fn switch(&mut self, reveal: bool) {
        if reveal == self.revealed {
            return;
        }
        let text = self.text();
        let from = self.current();
        let frame = from.frame();
        let hidden = from.isHidden();
        from.abortEditing();
        from.setStringValue(&NSString::from_str(""));
        from.setHidden(true);
        self.revealed = reveal;
        let to = self.current();
        to.setFrame(frame);
        to.setStringValue(&text);
        to.setHidden(hidden);
    }

    pub fn mask(&mut self) {
        self.switch(false);
    }

    pub fn place(&mut self, frame: Option<Frame>, reveal: bool, focus: bool) -> Result<()> {
        self.switch(reveal);
        let input = self.current();
        if let Some(f) = frame {
            let scale = self.window.backingScaleFactor();
            let height = 22_f64.min(f.height as f64 / scale);
            let top = (f.y as f64 + f.height as f64 / 2.) / scale;
            let center = if self.parent.isFlipped() {
                top
            } else {
                self.parent.bounds().size.height - top
            };
            input.setFrame(NSRect::new(
                NSPoint::new(f.x as f64 / scale + 6., center - height / 2.),
                NSSize::new((f.width as f64 / scale - 12.).max(1.), height),
            ));
            input.setHidden(false);
            if focus {
                self.window.makeFirstResponder(Some(input));
            }
        } else {
            input.setHidden(true);
        }
        Ok(())
    }
}

impl Drop for Control {
    fn drop(&mut self) {
        for field in [&*self.plain, &*self.secure as &NSTextField] {
            field.abortEditing();
            field.setStringValue(&NSString::from_str(""));
            field.removeFromSuperview();
        }
    }
}
