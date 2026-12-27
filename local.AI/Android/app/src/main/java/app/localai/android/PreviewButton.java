package app.localai.android;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.widget.Button;

/** A 24 dp line drawing centered in a 44 dp (or larger) native button. */
final class PreviewButton extends Button {
    enum Icon { PREVIOUS, NEXT, DELETE, DOWNLOAD, COMPARE, TRACE, SETTINGS, BRANCH }

    private final Icon icon;
    private final Paint pen = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final float density;
    private final int accent;
    private boolean floating;

    void setFloating() {
        floating = true;
    }

    PreviewButton(Context context, Icon icon, String label, int accent, OnClickListener click) {
        super(context);
        this.icon = icon;
        this.accent = accent;
        density = context.getResources().getDisplayMetrics().density;
        setContentDescription(label);
        // Android's tooltip consumes the long press and suppresses the release click.
        setTooltipText(label);
        setPadding(0, 0, 0, 0);
        setStateListAnimator(null);
        setOnClickListener(click);
        GradientDrawable mask = new GradientDrawable();
        mask.setShape(GradientDrawable.OVAL);
        mask.setColor(0xffffffff);
        setBackground(new RippleDrawable(ColorStateList.valueOf(0x2bffffff), null, mask));
        pen.setStrokeCap(Paint.Cap.ROUND);
        pen.setStrokeJoin(Paint.Join.ROUND);
        pen.setStrokeWidth(1.75f);
    }

    @Override protected void onDraw(Canvas canvas) {
        int state = canvas.save();
        canvas.translate(getWidth() / 2f, getHeight() / 2f);
        canvas.scale(density, density);
        boolean tool = icon == Icon.COMPARE || icon == Icon.TRACE;
        if (tool || icon == Icon.PREVIOUS || icon == Icon.NEXT) {
            pen.setStyle(Paint.Style.FILL);
            pen.setColor(floating ? 0xa60d1016 : tool ? 0x19ffffff : 0x800d1016);
            canvas.drawCircle(0, 0, floating ? 18 : tool ? 16 : 15, pen);
        }
        pen.setStyle(Paint.Style.STROKE);
        pen.setColor(floating ? 0xffffffff : isPressed() || isSelected() ? accent : 0xfff2f3f6);
        switch (icon) {
            case PREVIOUS, NEXT -> {
                float direction = icon == Icon.NEXT ? 1 : -1;
                canvas.drawLine(-2 * direction, -5, 3 * direction, 0, pen);
                canvas.drawLine(3 * direction, 0, -2 * direction, 5, pen);
            }
            case DOWNLOAD -> {
                canvas.drawLine(0, -9, 0, 3, pen);
                canvas.drawLine(-4.5f, -1.5f, 0, 3, pen);
                canvas.drawLine(4.5f, -1.5f, 0, 3, pen);
                canvas.drawLine(-8, 4, -8, 8, pen);
                canvas.drawLine(8, 4, 8, 8, pen);
                canvas.drawLine(-8, 8, 8, 8, pen);
            }
            case DELETE -> {
                canvas.drawLine(-9, -6, 9, -6, pen);
                canvas.drawRoundRect(-3.5f, -9.5f, 3.5f, -6, 1.5f, 1.5f, pen);
                canvas.drawRoundRect(-6.5f, -6, 6.5f, 9, 1.8f, 1.8f, pen);
                canvas.drawLine(-2, -2, -2, 5, pen);
                canvas.drawLine(2, -2, 2, 5, pen);
            }
            case COMPARE -> {
                canvas.drawLine(0, -9, 0, 9, pen);
                canvas.drawRoundRect(-8, -6.5f, 8, 6.5f, 2, 2, pen);
                pen.setStyle(Paint.Style.FILL);
                canvas.drawRoundRect(0, -6, 7.6f, 6, 1, 1, pen);
            }
            case TRACE -> {
                canvas.drawCircle(-5, 6, 2.7f, pen);
                canvas.drawCircle(6, -6, 2.7f, pen);
                canvas.drawLine(-5, -8, -5, 3.3f, pen);
                canvas.drawArc(-16, -9, 6, 3, 0, 90, false, pen);
            }
            case BRANCH -> {
                canvas.drawCircle(-6, 7, 2.5f, pen);
                canvas.drawCircle(-6, -7, 2.5f, pen);
                canvas.drawCircle(6, -7, 2.5f, pen);
                canvas.drawLine(-6, -4.5f, -6, 4.5f, pen);
                canvas.drawArc(-6, -11.5f, 6, 2.5f, 0, 90, false, pen);
                canvas.drawLine(-6, 2.5f, 0, 2.5f, pen);
            }
            case SETTINGS -> {
                canvas.drawLine(-9, -4.5f, -5.5f, -4.5f, pen);
                canvas.drawLine(-.5f, -4.5f, 9, -4.5f, pen);
                canvas.drawCircle(-3, -4.5f, 2.5f, pen);
                canvas.drawLine(-9, 4.5f, .5f, 4.5f, pen);
                canvas.drawLine(5.5f, 4.5f, 9, 4.5f, pen);
                canvas.drawCircle(3, 4.5f, 2.5f, pen);
            }
        }
        canvas.restoreToCount(state);
    }
}
