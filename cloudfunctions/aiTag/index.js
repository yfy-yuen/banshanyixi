// AI 预贴菜品标签（2026-12-21）
// 只生成建议、不写库；老板在后台逐条勾选后，才由 dataApi.aiApplyTags 局部写入 tagAttrs。
// 额度来自「小程序成长计划」AI 资源包；调用放在云函数里，符合 12/24 起的调用来源治理。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV, timeout: 60000 });

// 2026-12-24 起小程序成长计划 AI 资源包收紧调用来源：
// 云函数必须以本次调用的用户身份发起请求，才能识别为小程序来源并消耗免费额度。
exports.main = async (event, context) => {
  const dishes = Array.isArray(event.dishes) ? event.dishes.slice(0, 200) : [];
  const tagLib = (Array.isArray(event.tagLib) ? event.tagLib : [])
    .filter((t) => t && t.enabled !== false && t.name)
    .slice(0, 20);
  if (!dishes.length) return { error: '没有可贴标签的菜品' };
  if (!tagLib.length) return { error: '请先在标签库新增标签' };

  let sdk;
  try { sdk = require('@cloudbase/node-sdk'); }
  catch (e) { return { error: 'AI 依赖未安装：请在云函数目录选择「上传并部署：云端安装依赖」' }; }

  try {
    const env = (cloud.getWXContext() || {}).ENV || process.env.TCB_ENV || '';
    const initOpts = { user: { event, context } };
    if (env) initOpts.env = env;
    const app = sdk.init(initOpts);
    const model = app.ai().createModel('cloudbase');
    const defs = tagLib.map((t) => ({
      name: String(t.name).slice(0, 12),
      options: (Array.isArray(t.options) ? t.options : []).slice(0, 12).map(String),
    }));
    const input = dishes.map((d) => ({
      id: String(d.id || '').slice(0, 64),
      name: String(d.name || '').slice(0, 60),
      category: String(d.category || '').slice(0, 20),
      description: String(d.description || '').slice(0, 200),
    }));
    const res = await model.generateText({
      model: 'deepseek-v4.1-flash-1017',
      messages: [
        {
          role: 'system',
          content: '你是湘菜馆的标签助手。只输出严格 JSON 数组，不要任何解释、不要 Markdown。每项格式：{"id":"菜品id","attrs":{"标签名":"可选值"}}。只能使用给定的标签名和可选值；判断不确定就给空对象 {}。',
        },
        { role: 'user', content: JSON.stringify({ tags: defs, dishes: input }) },
      ],
    });
    let text = String((res && (res.text || res.content)) || '');
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const arr = JSON.parse(text);
    const allowed = {};
    defs.forEach((t) => { allowed[t.name] = t.options; });
    const suggestions = (Array.isArray(arr) ? arr : []).map((x) => {
      const attrs = {};
      const src = (x && x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs)) ? x.attrs : {};
      Object.keys(src).forEach((k) => {
        const v = String(src[k] == null ? '' : src[k]);
        if (allowed[k] && allowed[k].indexOf(v) >= 0) attrs[k] = v;
      });
      return { id: String((x && x.id) || ''), attrs };
    }).filter((x) => x.id && Object.keys(x.attrs).length);
    return { data: { suggestions } };
  } catch (e) {
    console.warn('[aiTag]', e && e.message);
    return { error: 'AI 暂时不可用：' + String((e && e.message) || e).slice(0, 120) };
  }
};
