const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

async function main() {
  const itemId = process.argv[2];
  if (!/^\d+$/.test(itemId ?? '')) throw new Error('需要商品 ID');
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'), {
    channel:'chromium',headless:false,args:['--ozone-platform=wayland'],timeout:16000,
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto('https://www.goofish.com/item?id='+itemId,{waitUntil:'domcontentloaded',timeout:15000});
    const trigger = page.getByText('商品码',{exact:true}).filter({visible:true}).first();
    await trigger.hover({timeout:9000});
    const qr = page.locator('canvas:visible').first();
    await qr.waitFor({state:'visible',timeout:5000});
    const box = await qr.boundingBox();
    if (!box || box.width < 100 || Math.abs(box.width-box.height) > 20) throw new Error('尚未显示完整商品码');
    const directory = process.env.GOOFISH_OUTPUT_DIR || path.resolve('outputs');
    mkdirSync(directory,{recursive:true});
    const filename = path.join(directory,'goofish-item-'+itemId+'-'+Date.now()+'.png');
    const png = await qr.evaluate(canvas => {
      const padded = document.createElement('canvas');
      padded.width = canvas.width * 3 + 64;
      padded.height = canvas.height * 3 + 64;
      const drawing = padded.getContext('2d');
      drawing.fillStyle = 'white';
      drawing.fillRect(0,0,padded.width,padded.height);
      drawing.imageSmoothingEnabled = false;
      drawing.drawImage(canvas,32,32,canvas.width*3,canvas.height*3);
      return padded.toDataURL('image/png').split(',')[1];
    });
    writeFileSync(filename,Buffer.from(png,'base64'));
    console.log(JSON.stringify({stage:'item_qr',id:itemId,file:filename,observedAt:new Date().toISOString()}));
  } finally {
    await context.close();
  }
}
main().catch(error=>{
  console.log(JSON.stringify({stage:'item_qr_error',error:error.message.split('\n')[0]}));
  process.exitCode=1;
});
