@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
if "%DSH_DESKTOP_NODE_EXECUTABLE%"=="" set "DSH_DESKTOP_NODE_EXECUTABLE=%~dp0..\..\..\EduWork-Electron.exe"
"%DSH_DESKTOP_NODE_EXECUTABLE%" --expose-internals %*
