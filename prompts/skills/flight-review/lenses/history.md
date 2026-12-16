# Lens: history

What the code's past says about the change. For each existing line the change modifies or deletes, read its history (`git log -L`, `git blame`, and the commits behind it): a change that reverts or undoes an earlier fix, reintroduces what an earlier commit removed, or drops a guard whose commit message explains why it exists. Where those commits name a pull request, read it through `pr://` (this repository only) for review comments that apply again. Cite the commit or pull request in the explanation.
