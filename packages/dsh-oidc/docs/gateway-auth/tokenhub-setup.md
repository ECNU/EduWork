# TokenHub 接入指南

**简体中文** | [English](tokenhub-setup.en.md)

让用户在 EduWork 中用浏览器登录 TokenHub，直接使用获授权的模型，不再复制长期有效的 API Key。

[TokenHub](https://github.com/astaxie/TokenHub) 提供网关。EduWork 使用标准的 OAuth 2.0 原生应用授权码流程（RFC 8252、PKCE `S256`），从 RFC 8414 元数据发现端点，模型请求使用一小时有效的 Access Token，Refresh Token 每次刷新都会轮换。服务端须包含原生客户端浏览器登录（[astaxie/TokenHub#451](https://github.com/astaxie/TokenHub/issues/451)）。

## 1. 管理员准备 TokenHub

将 `TOKENHUB_PUBLIC_BASE_URL` 设为用户实际访问的 HTTPS 地址，它就是 OAuth issuer；只有本机地址可以用 HTTP。控制台部署在子路径或另一个域名时，在 **系统设置 → 基础设置 → 控制台公开地址** 填写控制台地址。多实例和 Kubernetes 部署须转发 `/.well-known/oauth-authorization-server`，TokenHub 自带的 Nginx 配置和 Helm Chart 已包含这条路由，子路径部署见 TokenHub 部署文档。

在 **系统设置 → 原生客户端** 登记 EduWork：

| 字段 | 填写 |
| --- | --- |
| ID | 即 `client_id`，例如 `eduwork`，与 EduWork 配置中的 `clientId` 一致。 |
| 名称 | 授权页显示的客户端名称，例如 `EduWork`。 |
| 回调地址 | `http://127.0.0.1/oauth/callback`。登录时允许任意端口。 |

没有登记客户端时，TokenHub 不接受任何浏览器登录。停用客户端会拒绝新的登录和刷新。

从用户所在网络检查元数据，不需要登录：

```sh
curl --fail --silent --show-error https://tokenhub.example.org/.well-known/oauth-authorization-server
```

应返回 JSON：`issuer` 是公开地址；`authorization_endpoint`、`token_endpoint`、`revocation_endpoint` 与 issuer 同源；声明授权码与刷新、PKCE `S256`、public client 的 `none` 认证，以及 `authorization_response_iss_parameter_supported: true`。issuer 带路径时，元数据地址把 `/.well-known/oauth-authorization-server` 插在路径前，例如 issuer `https://example.org/tokenhub` 对应 `https://example.org/.well-known/oauth-authorization-server/tokenhub`。

## 2. 配置 EduWork

在设置中选择 **打开配置文件**，将下面 `organizations` 数组内的机构对象加入生效 `eduwork.jsonc` 的同名数组；直接使用插件时放入 Profile。完整示例见 [Enterprise Profile](../../examples/tokenhub.enterprise-profile.example.json)。

```json
{
  "schemaVersion": 1,
  "organizations": [
    {
      "schemaVersion": "dsh-oidc/v1alpha1",
      "id": "example-tokenhub",
      "displayName": "示例 TokenHub",
      "allowInsecureDevelopment": false,
      "auth": {
        "discoveryUrl": "https://tokenhub.example.org/.well-known/oauth-authorization-server",
        "clientId": "eduwork"
      },
      "provider": {
        "models": [{ "id": "example-chat", "type": "llm" }]
      }
    }
  ]
}
```

| 字段 | 如何填写 |
| --- | --- |
| `id` | 本机唯一且稳定的机构标识。 |
| `displayName` | 账户菜单中显示的机构名称。TokenHub 不向客户端返回用户名，登录后也显示这个名称。 |
| `auth.discoveryUrl` | 完整元数据地址，必须是 issuer 对应的 RFC 8414 地址。 |
| `auth.clientId` | 管理员登记的客户端 ID。填写它（且不启用 `experimentalOidcLlm`）即选择本接入方式。 |
| `auth.expectedIssuer` | 可选；填写后必须与元数据中的 `issuer` 完全一致。 |
| `provider.models` | 列出要在对话中使用的模型 ID，`type` 填 `llm`。 |

TokenHub 的 `/v1/models` 按 Anthropic 格式给每个模型标 `"type": "model"`，这只表示“这是一个模型”，不说明用途。EduWork 因此按本地配置的 `type` 判断用途，未列出的模型不会进入对话。

模型 API 地址由 issuer 追加 `/v1` 得到，不要另填 `provider.baseURL`；也不要填写 `client_secret`、scope 或 API Key。`allowInsecureDevelopment` 仅用于本机 HTTP 测试。保存后从托盘或应用菜单完全退出 EduWork，再重新启动。

## 3. 登录并使用模型

1. 在 EduWork 账户菜单选择该机构，发起登录，保持客户端运行。
2. 系统浏览器打开 TokenHub。未登录控制台时先登录（密码或单点登录），登录后回到授权页。
3. 授权页显示 EduWork、当前账号、项目、本机端口和有效期。`user` 角色使用个人 Key 项目；其他角色选择一个可以创建 Key 的项目。点击 **允许**。
4. 浏览器回到本机回调页面，EduWork 显示已连接。在模型选择器中选择该机构的模型并发送消息。

能否登录与在控制台创建 Key 的规则相同：账号和项目须为启用状态，角色须能为该项目创建 Key；命中 `api_key_create` 审批流程时，授权页会说明原因并拒绝登录。

## 4. 有效期、撤销与退出

| 项目 | 行为 |
| --- | --- |
| Access Token | 一小时有效。EduWork 在剩余不到一半有效期时自动刷新。 |
| Refresh Token | 每次刷新都会轮换；30 天未使用失效；一次登录最长 90 天。之后需要重新登录。 |
| 登录 Key | 每次授权在 Key 管理中对应一把标为“浏览器登录”的 Key，额度、模型权限、用量和审计按这把 Key 计算。 |
| 退出登录 | EduWork 清除本地会话，并向 TokenHub 撤销授权，这把 Key 随即失效。 |
| 管理员撤销 | 在 Key 管理中撤销或删除登录 Key，客户端立即失去访问权限，下次刷新时提示重新登录。 |
| 停用客户端 | 不再接受新的登录和刷新；已签发的 Access Token 在一小时内到期。 |

已使用过的 Refresh Token 再次出现时，TokenHub 会撤销整个授权，EduWork 随后要求重新登录。

## 5. 常见问题

| 现象 | 排查方向 |
| --- | --- |
| 提示元数据地址与 issuer 不符 | 核对 `TOKENHUB_PUBLIC_BASE_URL` 与 `discoveryUrl`；issuer 带路径时使用路径插入后的地址。 |
| 浏览器显示客户端未登记或回调不匹配 | 核对原生客户端的 ID、启用状态和回调地址 `http://127.0.0.1/oauth/callback`。 |
| 授权页提示无法登录 | 按授权页的原因处理：账号或项目已停用、角色不能创建 Key、命中审批流程。 |
| 登录成功但没有模型 | 在 `provider.models` 中列出模型并设 `type: "llm"`；再核对该项目的模型权限。 |
| 浏览器显示 `127.0.0.1` 拒绝连接 | 确认 EduWork 仍在运行、浏览器和 EduWork 在同一台电脑，从账户菜单重新发起登录。 |

协议字段和客户端实现见[网关认证协议参考](README.md)。问题报告不要附带授权码、Token 或完整回调 URL。
