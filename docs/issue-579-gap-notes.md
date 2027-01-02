# Data navigation (#579)

At 1440 and 390 pixels wide, Chromium showed two **Data sources** controls
across the section strip and card tabs before the change. The rebuilt
offline demo showed one at both widths. Opening `#/data/sources` selected
that tab and left both strip links unselected. From **Data**, one click
on the tab opened the same panel. Both **Data preparation** and **Notebooks**
opened from the strip. No page errors or HTTP requests were recorded.

As in `qs-data-landing.jpg`, the [Data page](images/data-landing.png)
groups **Datasets**, **Topics** and **Data sources** in the card. OpenSight
also has three more card tabs and a separate strip for the two page links.
Visual fidelity was not measured.
