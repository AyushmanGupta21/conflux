// Release builds are GUI apps: no console window on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    conflux_desktop::run();
}
