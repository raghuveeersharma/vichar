import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { PlusIcon, LogOutIcon, SettingsIcon, MenuIcon } from "lucide-react";
import toast from "react-hot-toast";
import { useAuth } from "../context/auth-context";
import { countUnsaved, flushOutbox } from "../libs/notes";
import { countQueued } from "../libs/outbox";
import Button from "./Button";
import ConfirmDialog from "./ConfirmDialog";
import ThemeToggle from "./ThemeToggle";

const Navbar = () => {
  const { user, checking, logout } = useAuth();
  const navigate = useNavigate();
  // How many notes logging out would destroy; 0 keeps the prompt closed.
  const [unsaved, setUnsaved] = useState(0);
  const [leaving, setLeaving] = useState(false);

  // daisyUI's dropdown opens on focus, so it stays open after a menu item is
  // clicked until something drops focus explicitly.
  const closeMenu = () => document.activeElement?.blur();

  const leave = async () => {
    await logout();
    toast.success("Logged out");
    navigate("/login", { replace: true });
  };

  // Logging out wipes this device, and some notes may have no other copy. Send what
  // can be sent first, then ask about whatever is left.
  const handelLogout = async () => {
    closeMenu();
    if (leaving) return;
    setLeaving(true);
    try {
      if (await countQueued(user._id)) await flushOutbox(user._id);
      const count = await countUnsaved(user._id);
      if (count) setUnsaved(count);
      else await leave();
    } finally {
      setLeaving(false);
    }
  };

  return (
    <>
      {/* Sticky rather than fixed, with a margin on every side, so the panel
          floats and its blurred edge stays visible instead of reading as a
          full-bleed opaque bar. */}
      <header className="sticky top-0 z-40 px-3 pt-3 sm:px-4 sm:pt-4">
        <div className="glass-panel mx-auto max-w-6xl px-4 py-3 sm:px-6">
          <div className="flex items-center justify-between gap-2">
            <Link to={"/"} className="flex items-center gap-2">
              <h1 className="text-2xl sm:text-3xl font-bold text-primary font-mono tracking-wide">
                Vichar
              </h1>
            </Link>
            {/* Render nothing while the session check is in flight, so the bar
                does not flash the wrong set of actions on load. */}
            {!checking && (
              <div className="flex items-center gap-2 sm:gap-4">
                <ThemeToggle />
                {user ? (
                  <>
                    <span className="hidden sm:inline text-sm text-base-content/70">
                      {user.name}
                    </span>
                    <Button
                      to="/create"
                      variant="primary"
                      icon={PlusIcon}
                      aria-label="New note"
                      size="xs"
                    >
                      new note
                    </Button>
                    {/* sm and up: settings and logout sit inline. Below that
                        they collapse into the hamburger menu next to it. */}
                    <Button
                      to="/settings"
                      variant="ghost"
                      icon={SettingsIcon}
                      size="sm"
                      className="hidden sm:inline-flex"
                    >
                      settings
                    </Button>
                    <Button
                      variant="ghost"
                      icon={LogOutIcon}
                      onClick={handelLogout}
                      loading={leaving}
                      size="sm"
                      className="hidden sm:inline-flex"
                    >
                      logout
                    </Button>

                    <div className="dropdown dropdown-end sm:hidden">
                      <div
                        tabIndex={0}
                        role="button"
                        className="btn btn-ghost btn-sm btn-square min-h-[44px] min-w-[44px]"
                        aria-label="Open menu"
                      >
                        <MenuIcon className="size-5" />
                      </div>
                      {/* The menu is glass-on-glass over the navbar panel, so it
                          uses the strong variant to stay legible. */}
                      <ul
                        tabIndex={0}
                        className="dropdown-content glass-panel-strong menu z-10 mt-3 w-48 gap-1 p-2"
                      >
                        <li className="menu-title px-3 py-1 text-xs">
                          {user.name}
                        </li>
                        <li>
                          <Link
                            to="/settings"
                            onClick={closeMenu}
                            className="min-h-[44px] items-center"
                          >
                            <SettingsIcon className="size-4" />
                            settings
                          </Link>
                        </li>
                        <li>
                          <button
                            onClick={handelLogout}
                            className="min-h-[44px] items-center text-error"
                          >
                            <LogOutIcon className="size-4" />
                            logout
                          </button>
                        </li>
                      </ul>
                    </div>
                  </>
                ) : (
                  <>
                    <Button to="/login" variant="ghost" size="sm">
                      log in
                    </Button>
                    <Button to="/signup" variant="primary" size="sm">
                      sign up
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>
      <ConfirmDialog
        open={unsaved > 0}
        title="Log out and delete notes?"
        message={
          unsaved === 1
            ? "1 note or change exists only on this device. Logging out deletes it permanently. To keep it, cancel and save it to the server first."
            : `${unsaved} notes or changes exist only on this device. Logging out deletes them permanently. To keep them, cancel and save them to the server first.`
        }
        confirmLabel="Delete and log out"
        onConfirm={leave}
        onClose={() => setUnsaved(0)}
      />
    </>
  );
};

export default Navbar;
