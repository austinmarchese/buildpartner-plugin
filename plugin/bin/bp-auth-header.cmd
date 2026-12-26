@echo off
rem bp-auth-header.cmd: the Windows twin of bp-auth-header. It only hands off to the
rem script through bp-node.cmd and passes the exit code through.
"%~dp0bp-node.cmd" "%~dp0bp-auth-header.mjs"
