import {test,expect} from '@playwright/test';

test('browser → loopback API → PostgreSQL/worker/private image → browser editor',async({page,browser})=>{
  const button=name=>page.getByRole('region',{name:'平台生成测试'}).getByRole('button',{name,exact:true});
  const open=async()=>{
    await page.getByRole('navigation',{name:'工作室导航'}).getByRole('button',{name:'AI 创作',exact:true}).click();
    await button('平台生成 · 测试点数').click();
  };
  await page.goto('/');
  await open();
  await button('开启本机测试会话').click();
  await page.getByLabel('平台生成提示词',{exact:true}).fill('一个橘色像素挂件');
  await page.getByLabel('同意预占 10 测试点数；生成成功后扣除').check();
  await button('确认生成 · 10 点').click();
  const tasks=page.getByRole('list',{name:'平台任务'});
  const ready=async()=>await expect(tasks.getByRole('button').first()).toContainText('已完成',{timeout:20000});
  await ready();
  await page.reload();
  await open();
  await ready();
  await expect(tasks.getByRole('button')).toHaveCount(1);
  await tasks.getByRole('button').first().click();
  const preview=page.getByRole('region',{name:'平台作品预览'}).getByRole('img');
  await expect(preview).toBeVisible();
  const src=await preview.getAttribute('src');
  const other=await browser.newContext();
  try {
    const origin=new URL(page.url()).origin;
    const otherPage=await other.newPage();
    await otherPage.goto(origin);
    assertStatus(await otherPage.evaluate(async()=> (await fetch('/api/platform/dev/session',{method:'POST',headers:{'x-douge-platform':'1'}})).status),201);
    assertStatus((await other.request.get(new URL(src,origin).href)).status(),404);
  } finally { await other.close(); }
  await button('转为图纸并打开编辑器').click();
  await expect(page.getByRole('region',{name:'平台生成测试'})).toBeHidden();
});
function assertStatus(actual, expected){expect(actual).toBe(expected);}
