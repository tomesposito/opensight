// The edit runs in a blank Chromium canvas. Product coordinates are CSS
// pixels from capture.mjs, at 3x resolution. Every scene is time-addressable.
export async function install({ files, question, prompt, portrait }) {
  const W = 1920, H = 1080, pictures = {};
  await Promise.all(Object.entries(files).map(async ([name, url]) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    pictures[name] = image;
  }));
  const canvas = document.createElement('canvas');
  canvas.width = portrait ? H : W;
  canvas.height = portrait ? W : H;
  const c = canvas.getContext('2d', { alpha: false });
  c.imageSmoothingQuality = 'high';
  const ink = '#0c1c3e', blue = '#215be6';
  const clamp = v => Math.min(1, Math.max(0, v));
  const mix = (a, b, t) => a + (b - a) * t;
  const ease = v => (v = clamp(v), v * v * (3 - 2 * v));
  const out = v => 1 - Math.pow(1 - clamp(v), 4);
  const during = (t, start, end) => ease((t - start) / (end - start));
  const matte = (x, y, w, h, r) => {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
  };
  function paint(stops, x, y, u, v) {
    const g = c.createLinearGradient(x, y, u, v);
    stops.forEach((color, i) => g.addColorStop(i / (stops.length - 1), color));
    return g;
  }
  function label(text, x, y, size, weight, color = ink, spacing = 0, align = 'left') {
    c.font = weight + ' ' + size + 'px "Helvetica Neue", Arial, sans-serif';
    c.letterSpacing = spacing + 'px';
    c.fillStyle = color;
    c.textAlign = align;
    c.fillText(text, x, y);
  }

  // Slow arcs follow the curves of the OpenSight mark. Their period is
  // exactly one loop, including the moving highlight behind the cards.
  function background(t) {
    const phase = t / 28 * Math.PI * 2;
    const sway = Math.sin(phase) * 55;
    c.fillStyle = paint(['#fbfdff', '#e7f3ff', '#c8d9ff'], 240, 45, 1620, 1240);
    c.fillRect(0, 0, W, H);
    const glow = (x, y, r, a, b) => {
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, a); g.addColorStop(1, b);
      c.fillStyle = g; c.fillRect(0, 0, W, H);
    };
    glow(1740, 784 + sway, 940, '#737cffdd', '#8284ff00');
    glow(1020 + sway, 1170, 750, '#2ac3ffbb', '#56caff00');
    glow(1200, -80, 780, '#abedff92', '#a8eeff00');
    c.save();
    c.beginPath(); c.rect(0, 0, W, H); c.clip();
    for (let i = 0; i < 3; i++) {
      c.beginPath();
      c.moveTo(100 - i * 520, H + 150);
      c.bezierCurveTo(1170 + sway, 1050 + i * 45, 1450 - i * 80, 780 - i * 160, 1600 + 195 * i + sway, -120);
      c.lineTo(W + 420, -120); c.lineTo(W + 420, H + 160); c.closePath();
      c.fillStyle = paint(['#ffffff1c', '#ffffff65', '#ffffff08'], 590, 980, 1720, 190);
      c.fill();
      c.strokeStyle = '#ffffff86'; c.lineWidth = 2; c.stroke();
    }
    for (let i = 0; i < 26; i++) {
      c.beginPath();
      c.moveTo(-20, 825 + i * 11);
      c.bezierCurveTo(600, 980 + sway + i * 17, 1110, 1240 - i * 9, 1980, 330 + sway + i * 26);
      c.strokeStyle = i % 5 === 0 ? '#5084f63c' : '#3e76ff26';
      c.lineWidth = 1.5; c.stroke();
    }
    c.restore();
  }

  function masthead(t) {
    if (portrait) {
      c.drawImage(pictures.brand, 76, 94, 57, 57);
      label('opensight', 149, 139, 54, 700, ink, -2);
      label('Sample data  ·  Simulated AI', 1004, 136, 33, 500, '#304b7b', -.4, 'right');
      label('getopensight.org', H / 2, 1774, 42, 600, ink, -1, 'center');
      c.fillStyle = '#ffffffbb'; matte(86, 1681, 908, 6, 3); c.fill();
      c.fillStyle = blue; matte(86, 1681, t / 28 * 908, 6, 3); c.fill();
      return;
    }
    c.drawImage(pictures.brand, 95, 76, 58, 58);
    label('opensight', 170, 123, 54, 700, ink, -2);
    label('Sample data  ·  Simulated AI', W - 96, 118, 34, 500, '#304b7b', -.4, 'right');
  }

  // Layer one cut over the next, with physical motion continuing through
  // the transition. All timeline positions are in seconds.
  function layer(opacity, x, y, scale, angle, draw) {
    if (opacity <= 0) return;
    c.save();
    c.globalAlpha *= clamp(opacity);
    c.translate(x, y); c.rotate(angle); c.scale(scale, scale);
    draw();
    c.restore();
  }

  function headline(kicker, lines, t, description = [], size = 104, subtitle) {
    if (portrait) {
      const intro = out((t + .08) / .48);
      const font = size * 1.2;
      const caption = subtitle ?? (description.length === 2 ? description.join(' ') : '');
      const mid = caption ? 447 : 479;
      layer(intro, H / 2, mid - 184 + (1 - intro) * 20, 1, 0,
        () => label(kicker, 0, 0, 34, 700, blue, 3, 'center'));
      lines.forEach((line, i) => {
        const u = out((t - i * .065) / .55);
        const accent = paint(['#125ccf', '#3551e9', '#6040df'], -330, 0, 330, 0);
        layer(u, H / 2, mid + (i - .22) * font * 1.04 + (1 - u) * 60, 1, 0,
          () => label(line, 0, 0, font, 700, i ? accent : ink, -.042 * font, 'center'));
      });
      if (caption) layer(out((t - .15) / .6), H / 2, 647, 1, 0,
        () => label(caption, 0, 0, 48, 500, '#334978', -1, 'center'));
      return;
    }
    const gap = size * 1.04;
    const start = 561 - (lines.length - 1) * gap / 2 - description.length * 25;
    const enter = out((t + .08) / .48);
    layer(enter, 96, start - size - 35 + 24 * (1 - enter), 1, 0, () => {
      c.fillStyle = blue; matte(0, -14, 52, 6, 3); c.fill();
      label(kicker, 73, 0, 31, 700, blue, 3);
    });
    lines.forEach((line, i) => {
      const rise = out((t - i * .065) / .55);
      layer(rise, 91, start + i * gap + (1 - rise) * 58, 1, 0, () => {
        const accent = paint(['#125ccf', '#3551e9', '#6040df'], 0, 0, 610, 0);
        label(line, 0, 0, size, 700, i === lines.length - 1 ? accent : ink, -.042 * size);
      });
    });
    const arrive = out((t - .15) / .6);
    description.forEach((line, i) => layer(arrive, 96, start + lines.length * gap - 20 + i * 56 + (1 - arrive) * 28, 1, 0,
      () => label(line, 0, 0, 45, 500, '#374e77', -1)));
  }

  // Coordinates inside a shot are preserved for highlights and cursor paths.
  let camera;
  function card(name, cx, cy, width, crop, { pad = 16, angle = 0, opacity = 1, draw, color = '#fff' } = {}) {
    if (portrait) {
      // Recompose the original captures around a lower anchor so the
      // tall export can keep its typography above the action.
      const [origin, factor] = camera;
      cx = H / 2 + (cx - origin) * factor;
      cy = 1165 + (cy - 580) * factor;
      width *= factor;
      pad *= factor;
    }
    const image = pictures[name];
    const [x, y, w, h] = crop ?? [0, 0, image.width / 3, image.height / 3];
    const scale = width / w;
    const offset = pad / scale, r = (pad + 15) / scale;
    layer(opacity, cx, cy, scale, angle, () => {
      c.save();
      matte(-w / 2 - offset, -h / 2 - offset, w + offset * 2, h + offset * 2, r);
      c.shadowColor = '#10367430'; c.shadowBlur = 72; c.shadowOffsetY = 34;
      c.fillStyle = color; c.fill();
      c.shadowColor = '#1f3f7e16'; c.shadowBlur = 12; c.shadowOffsetY = 7; c.fill();
      c.restore();
      c.save();
      matte(-w / 2, -h / 2, w, h, 13 / scale); c.clip();
      c.drawImage(image, x * 3, y * 3, w * 3, h * 3, -w / 2, -h / 2, w, h);
      c.restore();
      c.translate(-w / 2 - x, -h / 2 - y);
      if (draw) draw(scale);
    });
  }

  function pointer(x, y, scale, t, opacity = 1) {
    const hit = during(t, -.12, 0) - during(t, 0, .17);
    layer(opacity, x, y, (1 - hit * .19) / scale, -.16, () => {
      if (t >= 0 && t < .48) {
        const u = out(t / .48);
        c.beginPath(); c.arc(0, 0, 12 + 59 * u, 0, Math.PI * 2);
        c.lineWidth = 4; c.strokeStyle = 'rgba(35,101,255,' + (1 - t / .48) + ')'; c.stroke();
      }
      c.shadowColor = '#041e4859'; c.shadowBlur = 9; c.shadowOffsetY = 5;
      c.lineJoin = 'round'; c.strokeStyle = '#fff'; c.lineWidth = 6; c.fillStyle = '#101c37';
      const shape = new Path2D('M0 0 L51 42 L29 44 L40 69 L26 75 L15 49 L0 65 Z');
      c.stroke(shape); c.shadowColor = 'transparent'; c.fill(shape);
    });
  }

  function highlight(x, y, w, h, progress) {
    if (!progress) return;
    matte(x, y, w * progress, h, 4);
    c.fillStyle = '#46c9ff29'; c.fill();
    c.lineWidth = 1.3; c.strokeStyle = '#1d82e2b0'; c.stroke();
  }

  function typed(text, t) {
    let delay = 0, i = 0;
    while (i < text.length && t >= delay) {
      delay += text[i] === ' ' ? .107 : .052 + .012 * Math.cos(i * 1.7);
      i++;
    }
    return i;
  }

  function ask(t) {
    headline('SALES LEAD / AI ASSISTANT', ['Which region', 'led in revenue?'], t + .8, [], 83, 'Ask in your own words.');
    const u = during(t, .12, 2.92);
    const lift = Math.sin(t * 1.25);
    card('month', 1460 - u * 31, 427 - lift * 24, 670, null, { angle: .095, opacity: .93 });
    card('breakdown', 1130 + u * 20, 757 + lift * 24, 705, null, { angle: -.08, opacity: .96 });
    const travel = during(t, 2.15, 2.98);
    card('ask' + typed(question, t - .32), 1293, 561 + 8 * lift, 1000 + u * 57, [0, 0, 398, 198], {
      pad: 30, draw: s => pointer(265 + 111 * travel, 165 - 30 * travel + 8 * Math.sin(travel * Math.PI),
        s, t - 3.04, during(t, 2, 2.37)),
    });
  }

  function answer(t) {
    const check = during(t, 5.92, 6.39);
    layer(1 - check, -35 * check, 0, 1, 0, () => headline('REGIONAL SALES', ['East leads', 'at $44,000.'], t - 3.26, [], 104, 'The AI Assistant totals revenue by region.'));
    layer(check, 24 * (1 - check), 0, 1, 0, () => headline('SALES LEAD', ['Check the', 'numbers.'], t - 5.99,
      ['East beat West', 'by $10,330.']));
    const click = 6.73;
    const scroll = during(t, click + .08, click + .94);
    const w = mix(856 + 30 * during(t, 3.42, 6.35), 953, scroll);
    const y = mix(538, 876, scroll), h = mix(367, 279, scroll);
    const move = during(t, 5.56, click - .09);
    const focus = during(t, 4.25, 4.68) * (1 - during(t, 5.4, 5.9));
    card(t < click ? 'answer' : 'proof', 1313, mix(585, 654, scroll), w, [9, y, 380, h], {
      draw: s => {
        // A staggered bottom-up reveal of the photographed bars. Mask
        // with the chart's own adjacent grid, retaining its exact values.
        if (t < 4.4) {
          [641, 697, 715, 672].forEach((top, i) => {
            const visible = out((t - 3.4 - i * .082) / .67);
            const height = (775 - top) * (1 - visible);
            if (height > .05) c.drawImage(pictures.answer, 264, 3 * top, 18, 3 * height,
              97 + i * 66.25, top, 49, height);
          });
        }
        highlight(95, 638, 53, 139, focus);
        const first = during(t, 7.78, 8.21), second = during(t, 8.4, 8.9);
        highlight(31, 953, 338, 43, first);
        highlight(31, 1094, 338, 43, second);
        pointer(127 - 30 * move + 21 * Math.sin(move * Math.PI), 644 + 246 * move, s, t - click,
          during(t, 5.32, 5.7) * (1 - during(t, 6.88, 7.11)));
      },
    });
    const show = out((t - 8.72) / .66);
    card('proof', 1210 + 80 * (1 - show), 237 + (1 - show) * 30, 838, [0, 351, 398, 30], {
      pad: 16, opacity: show, angle: -.02 * show,
    });
  }

  function build(t) {
    headline('ANALYST / AI ASSISTANT', ['Build a sales', 'overview.'], t - 10.8, [], 92, 'Start a dashboard with one prompt.');
    const click = 11.7, open = out((t - click) / .62);
    const move = during(t, 11, click - .08);
    card(t < click ? 'answer' : 'build', 1277, 508 - 137 * open, 1056, [0, 0, 398, 90], {
      pad: 24, draw: s => pointer(196 + 83 * move, 97 - 29 * move, s, t - click,
        during(t, 10.92, 11.19) * (1 - during(t, 11.88, 12.16))),
    });
    const hit = 14.05, reach = during(t, 13.48, hit - .06);
    card('plan' + typed(prompt, t - 12.01), 1277, 720 - 51 * open, 1045, null, {
      opacity: open, pad: 29, draw: s => pointer(216 + 121 * reach, 61 - 35 * reach + 11 * Math.sin(reach * Math.PI),
        s, t - hit, during(t, 13.42, 13.69)),
    });
  }

  // Use the full-height total from the added sheet in both close-ups.
  const totalCrop = [442, 329, 248, 159];
  function review(t) {
    const dt = t - 14.22;
    headline('ANALYST', ['Review all', 'four views.'], dt, [], 104, 'Total, region, month and category.');
    const shots = [
      ['editor', 958, 376, 514, totalCrop], ['month', 1534, 375, 535],
      ['region', 958, 753, 532], ['category', 1534, 753, 532],
    ];
    shots.forEach(([name, x, y, w, crop], i) => {
      const u = out((dt - i * .13) / .73);
      card(name, x, y + (1 - u) * 190 + 6 * Math.sin(i + dt * 1.8), w * (.9 + u * .1), crop, {
        opacity: u, angle: (1 - u) * .08, pad: 10,
      });
    });
  }

  function edit(t) {
    headline('ANALYST', ['Edit the', 'chart.'], t - 16.86, ['Show each', 'category’s share.']);
    const click = 18.44;
    const slide = during(t, 17.2, click - .08);
    const change = during(t, click, click + .45);
    const crop = [0, 616, 398, 77];
    card(t < click ? 'bar' : 'pie', 1278, 287, 1005, crop, { pad: 17,
      draw: s => pointer(202 + slide * 173, 683 - slide * 11 - Math.sin(slide * Math.PI) * 22,
        s, t - click, during(t, 17.1, 17.5) * (1 - during(t, 18.7, 18.97))),
    });
    if (change < 1) card('category', 1290, 729, 867, null, { opacity: 1 - change });
    if (change) card('breakdown', 1290, 729 + 65 * (1 - change), 867, null, {
      opacity: change, draw: () => {
        const sweep = out((t - click - .16) / .84);
        if (sweep === 1) return;
        c.beginPath(); c.moveTo(309, 162);
        c.arc(309, 162, 80, -Math.PI / 2 + sweep * 2 * Math.PI, Math.PI * 1.5);
        c.fillStyle = '#fff'; c.fill();
      },
    });
  }

  function accept(t) {
    headline('ANALYST', ['Add the', 'new sheet.'], t - 20.34, [], 104, 'Accept the draft when it’s ready.');
    const move = during(t, 20.73, 21.85);
    card('month', 1351, 535, 850, null, { angle: .065 });
    card('breakdown', 1160, 699, 725, null, { angle: -.065 });
    card('approve', 1270, 540, 1136, [2, 2, 428, 74], {
      color: '#e8f3f8', pad: 25, draw: s => pointer(246 - 169 * move, 90 - 36 * move - 15 * Math.sin(move * Math.PI),
        s, t - 21.96, during(t, 20.55, 21)),
    });
  }

  function explore(t) {
    headline('MONTHLY SALES', ['December', 'hit $14,230.'], t - 22.18, [], 100, 'The strongest month of the year.');
    const zoom = during(t, 22.79, 23.45);
    const reach = during(t, 23.11, 23.88);
    const hover = 23.88;
    if (zoom < 1) card('editor', 1284, 600, 1056, [425, 163, 1081, 793], { pad: 13, opacity: 1 - zoom });
    // Follow the monthly chart out of its actual position on the sheet.
    card(t < hover ? 'trend' : 'peak', mix(1547, 1273, zoom), mix(771, 586, zoom),
      mix(509, 1036, zoom), [4, 0, 513, 354], {
        opacity: during(t, 22.77, 23.07), pad: 21 * zoom,
        draw: s => pointer(280 + reach * 192, 220 - reach * 135 + Math.sin(reach * Math.PI) * 30, s,
          1, during(t, 23.13, 23.38)),
      });
  }

  function finish(t) {
    const dt = t - 25.43;
    headline('EDITABLE DRAFT', ['Your sales', 'overview.'], dt, ['getopensight.org'], 104, 'Explore the free demo.');
    card('month', 1367, 451 - out(dt / .7) * 8, 853, null, { angle: .042 });
    card('breakdown', 1064, 752 - out(dt / .76) * 30, 674, null, { angle: -.053 });
    card('editor', 1579, 799 - out(dt / .8) * 29, 478, totalCrop, { angle: .035 });
  }

  const cuts = [[0, ask], [3.33, answer], [10.93, build], [14.29, review], [16.94, edit],
    [20.41, accept], [22.24, explore], [25.43, finish], [27.66, ask]];
  const portraitCameras = new Map([
    [ask, [1293, .8]], [answer, [1313, .91]], [build, [1277, .84]], [review, [1246, .79]],
    [edit, [1280, .88]], [accept, [1270, .77]], [explore, [1268, .82]], [finish, [1278, .78]],
  ]);
  window.drawFrame = (t, png) => {
    c.save();
    if (portrait) c.transform(0, 1, -1, 0, H, 0);
    background(t);
    c.restore();
    cuts.forEach(([start, scene], i) => {
      const next = cuts[i + 1]?.[0] ?? 29;
      if (t < start || t > next + .36) return;
      camera = portraitCameras.get(scene);
      const incoming = i === 0 ? 1 : out((t - start) / .36);
      const outgoing = during(t, next, next + .3);
      layer(incoming * (1 - outgoing), (1 - incoming) * 155 - outgoing * 106, 0, 1, 0,
        () => scene(i === cuts.length - 1 ? t - 28 : t));
    });
    masthead(t);
    return canvas.toDataURL(png ? 'image/png' : 'image/jpeg', .98).split(',')[1];
  };
}
