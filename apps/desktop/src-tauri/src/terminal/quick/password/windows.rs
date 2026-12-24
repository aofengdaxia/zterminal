use super::{Frame, Result, UNAVAILABLE, Zeroizing};
use std::{sync::mpsc, thread, time::Duration};
use tauri::WebviewWindow;
use winsafe::{HWND, HwndPlace, POINT, SIZE, co, gui, prelude::*};

// WinSafe builds EDIT controls during WM_CREATE. Its hidden owner supplies the
// message loop; only the two child edits ever attach to the Tauri client area.
struct Edits {
    owner: gui::WindowMain,
    secure: gui::Edit,
    plain: gui::Edit,
    revealed: bool,
}

impl Edits {
    fn attach(parent: &HWND, value: &str) -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let Ok(_guard) = super::super::native::claim_ui() else {
                return;
            };
            let owner = gui::WindowMain::new(gui::WindowMainOpts {
                style: co::WS::POPUP,
                process_dlg_msgs: false,
                ..Default::default()
            });
            let make = |style| {
                gui::Edit::new(
                    &owner,
                    gui::EditOpts {
                        control_style: style | co::ES::AUTOHSCROLL,
                        window_style: co::WS::CHILD | co::WS::CLIPSIBLINGS,
                        ..Default::default()
                    },
                )
            };
            let secure = make(co::ES::PASSWORD);
            let plain = make(co::ES::LEFT);
            let host = owner.clone();
            owner.on().wm_create(move |_| {
                if tx
                    .send((host.clone(), secure.clone(), plain.clone()))
                    .is_err()
                {
                    host.close();
                }
                Ok(0)
            });
            let _ = owner.run_main(Some(co::SW::HIDE));
        });
        let (owner, secure, plain) = rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| UNAVAILABLE)?;
        let pair = Self {
            owner,
            secure,
            plain,
            revealed: false,
        };
        for input in [&pair.secure, &pair.plain] {
            input.hwnd().SetParent(parent).map_err(|_| UNAVAILABLE)?;
        }
        pair.secure.set_text(value).map_err(|_| UNAVAILABLE)?;
        Ok(pair)
    }

    fn current(&self) -> &gui::Edit {
        if self.revealed {
            &self.plain
        } else {
            &self.secure
        }
    }

    fn value(&self) -> Result<Zeroizing<String>> {
        self.current()
            .text()
            .map(Zeroizing::new)
            .map_err(|_| UNAVAILABLE)
    }

    fn place(&mut self, frame: Frame, reveal: bool, focus: bool) -> Result<()> {
        if self.revealed != reveal {
            let text = self.value()?;
            let old = self.current();
            old.hwnd().ShowWindow(co::SW::HIDE);
            old.set_text("").map_err(|_| UNAVAILABLE)?;
            self.revealed = reveal;
            self.current().set_text(&text).map_err(|_| UNAVAILABLE)?;
        }
        let input = self.current().hwnd();
        input
            .SetWindowPos(
                HwndPlace::Place(co::HWND_PLACE::TOP),
                POINT::with(frame.x as i32, frame.y as i32),
                SIZE::with(frame.width as i32, frame.height as i32),
                co::SWP::SHOWWINDOW | co::SWP::NOACTIVATE,
            )
            .map_err(|_| UNAVAILABLE)?;
        if focus {
            input.SetFocus();
        }
        Ok(())
    }
}

impl Drop for Edits {
    fn drop(&mut self) {
        for edit in [&self.secure, &self.plain] {
            if edit.hwnd().IsWindow() {
                edit.hwnd().ShowWindow(co::SW::HIDE);
                let _ = edit.set_text("");
                let _ = edit.hwnd().SetParent(self.owner.hwnd());
            }
        }
        if self.owner.hwnd().IsWindow() {
            self.owner.close();
        }
    }
}

pub struct Control {
    parent: HWND,
    edits: Option<Edits>,
    pending: Zeroizing<String>,
    frame: Option<Frame>,
}

impl Control {
    pub fn new(window: &WebviewWindow, value: &str) -> Result<Self> {
        let target = window.hwnd().map_err(|_| UNAVAILABLE)?;
        let parent = HWND::GetActiveWindow()
            .filter(|w| w.ptr().cast() == target.0)
            .ok_or(UNAVAILABLE)?;
        Ok(Self {
            parent,
            edits: None,
            pending: Zeroizing::new(value.to_owned()),
            frame: None,
        })
    }

    pub fn value(&self) -> Result<Zeroizing<String>> {
        self.edits
            .as_ref()
            .map_or_else(|| Ok(self.pending.clone()), Edits::value)
    }

    pub fn mask(&mut self) {
        if let Some(edits) = &mut self.edits
            && let Some(frame) = self.frame
            && edits.revealed
            && edits.place(frame, false, false).is_err()
        {
            edits.plain.hwnd().ShowWindow(co::SW::HIDE);
        }
    }

    pub fn place(&mut self, frame: Option<Frame>, reveal: bool, focus: bool) -> Result<()> {
        self.frame = frame;
        if let Some(frame) = frame {
            if self.edits.is_none() {
                self.edits = Some(Edits::attach(&self.parent, &self.pending)?);
                self.pending = Zeroizing::new(String::new());
            }
            self.edits
                .as_mut()
                .ok_or(UNAVAILABLE)?
                .place(frame, reveal, focus)?;
        } else if let Some(edits) = self.edits.take() {
            self.pending = edits.value()?;
        }
        Ok(())
    }
}
