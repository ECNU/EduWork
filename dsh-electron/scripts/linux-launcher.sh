#!/bin/sh
# Keep Chromium's normal user-namespace sandbox. In particular, an AppArmor
# restriction is not permission to turn the sandbox off or change host policy.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
for argument do
  case "$argument" in
    --no-sandbox|--no-sandbox=*|--disable-gpu-sandbox|--disable-gpu-sandbox=*)
      printf '%s\n' 'EduWork: 此 Linux 原型不支持关闭 Electron 沙箱。Sandbox-disabling options are not supported.' >&2
      exit 78
      ;;
  esac
done

"$here/eduwork.bin" --password-store=gnome-libsecret "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 143' TERM HUP
trap 'kill -INT "$child" 2>/dev/null; wait "$child"; exit 130' INT
wait "$child"
result=$?
trap - TERM HUP INT
if [ "$result" -ne 0 ]; then
  printf '%s\n' "EduWork 启动失败（退出码 $result）。Electron 沙箱保持启用；请检查上方原始错误。" >&2
  printf '%s\n' '若错误涉及 sandbox 或 user namespace，请联系管理员为 EduWork 配置允许用户命名空间的 AppArmor 策略，或使用兼容的 Linux 环境。请勿关闭沙箱或全局关闭系统安全限制。' >&2
  printf '%s\n' 'EduWork launch failed; the Electron sandbox was not disabled. For sandbox/user namespace errors, ask your administrator for an application-specific AppArmor userns policy or use a compatible Linux environment.' >&2
  if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
    printf 'AppArmor restrict_unprivileged_userns=%s\n' "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" >&2
  fi
fi
exit "$result"
